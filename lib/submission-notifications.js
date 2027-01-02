import { Resend } from "resend";
import { UUID_PATTERN, loadDeliveryRecord } from "./certificate-record.js";
import { renderCertificatePdf } from "./certificate-pdf.js";
import { buildSubmissionEmail, REJECTION_REASONS } from "./submission-email-templates.js";

const result = status => ({status});
function emailAddress(value) {
  if(typeof value!=="string")return null;
  const s=value.trim();
  if(s.length>320 || !/^[^\s<>,;@]+@[^\s<>,;@]+\.[^\s<>,;@]+$/u.test(s) || /[\p{Cc}]/u.test(s))return null;
  return s;
}
async function recipientFor(supabase,record) {
  if(record.user_id === null) return emailAddress(record.email); // historical unlinked record
  if(typeof record.user_id!=="string"||!UUID_PATTERN.test(record.user_id))return null;
  const {data,error}=await supabase.auth.admin.getUserById(record.user_id);
  const account=data?.user;
  if(error||!account||account.id!==record.user_id||!account.email_confirmed_at)return null;
  return emailAddress(account.email);
}
function sameRecord(a,b) {
  return !!b && a.submission_id===b.submission_id && a.review_version===b.review_version
    && a.slot_code===b.slot_code && a.image_file_name===b.image_file_name
    && a.user_id===b.user_id && a.approval_status===b.approval_status
    && a.full_name===b.full_name && a.country===b.country
    && a.review_rejection_reason===b.review_rejection_reason
    && a.room===b.room && a.wall===b.wall
    && a.coordinates.layout===b.coordinates.layout
    && a.coordinates.section===b.coordinates.section
    && a.coordinates.view===b.coordinates.view
    && a.coordinates.position===b.coordinates.position;
}
async function finish(supabase,eventId,state,providerId=null) {
  try {
    const {data,error}=await supabase.rpc("finish_submission_notification",{
      p_event_id:eventId,p_state:state,p_provider_message_id:providerId,
    });
    return !error&&data===true;
  }catch{return false;}
}

// No caller of this internal helper can supply a free-form recipient.
// The provider starts only after a persistent, exclusive ledger claim.
// All failures are status values: never undo a committed review/upload.
export async function sendSubmissionNotification({
  supabase,submissionId,kind,expectedReviewVersion,expectedOwnerId,
  expectedImageFileName,mode="automatic",requestId=null,historicalReason=null,
}, dependencies={}) {
  if(process.env.VERCEL_ENV!=="production")return result("not_attempted");
  if(!process.env.RESEND_API_KEY)return result("failed_before_send");
  const receipt=kind==="submitted"||kind==="replacement_submitted";
  if(!["submitted","replacement_submitted","approved","rejected"].includes(kind)
    ||typeof submissionId!=="string"||!UUID_PATTERN.test(submissionId)
    ||!["automatic","manual"].includes(mode)
    ||(mode==="manual"&&(receipt||typeof requestId!=="string"||!UUID_PATTERN.test(requestId)))
    ||(mode==="automatic"&&requestId!==null)
    ||(!receipt&&(!Number.isInteger(expectedReviewVersion)||expectedReviewVersion<0))
    ||(receipt&&(typeof expectedOwnerId!=="string"||!UUID_PATTERN.test(expectedOwnerId)
      ||typeof expectedImageFileName!=="string"||!expectedImageFileName)))return result("ineligible");

  let eventId=null,providerStarted=false,providerId=null;
  try {
    const state=receipt?"pending":kind;
    const record=await loadDeliveryRecord(supabase,submissionId,state,expectedReviewVersion);
    if(!record||(receipt&&(record.user_id!==expectedOwnerId||record.image_file_name!==expectedImageFileName)))return result("ineligible");
    let reason=null;
    if(kind==="rejected"){
      if(REJECTION_REASONS.has(record.review_rejection_reason)){
        if(historicalReason!==null&&historicalReason!==record.review_rejection_reason)return result("ineligible");
        reason=record.review_rejection_reason;
      }else if(mode==="manual"&&record.review_rejection_reason===null&&REJECTION_REASONS.has(historicalReason)){
        // An older rejection has no stored official reason; only an explicit
        // admin-selected existing reason is accepted for a historical resend.
        reason=historicalReason;
      }else return result("ineligible");
    }else if(historicalReason!==null)return result("ineligible");

    const initialAddress=await recipientFor(supabase,record);
    if(!initialAddress)return result("ineligible");
    const pdf=kind==="approved"?await (dependencies.renderPdf??renderCertificatePdf)(record):null;
    // Ensure the template can be built before reserving an exclusive attempt.
    buildSubmissionEmail(record,kind,initialAddress,pdf,reason);
    const {data:claim,error:claimError}=await supabase.rpc("claim_submission_notification",{
      p_submission_id:submissionId,p_review_version:record.review_version,
      p_kind:kind,p_mode:mode,p_request_id:requestId,
    });
    if(claimError||!claim||typeof claim!=="object")return result("needs_review");
    if(claim.outcome!=="claimed"){
      return result(["already_accepted","needs_review","failed","ineligible","invalid"].includes(claim.outcome)?claim.outcome:"needs_review");
    }
    if(typeof claim.event_id!=="string"||!UUID_PATTERN.test(claim.event_id))return result("needs_review");
    eventId=claim.event_id;
    // The claim checks the current version. Check again immediately before
    // sending, including the actual slot data and confirmed account email.
    const recheck=await loadDeliveryRecord(supabase,submissionId,state,record.review_version);
    const address=recheck&&sameRecord(record,recheck)?await recipientFor(supabase,recheck):null;
    if(!address||address!==initialAddress){
      return result(await finish(supabase,eventId,"failed")?"ineligible":"needs_review");
    }
    const payload=buildSubmissionEmail(recheck,kind,address,pdf,reason);
    const resend=dependencies.resend??new Resend(process.env.RESEND_API_KEY);
    providerStarted=true;
    const sent=await resend.emails.send(payload,{idempotencyKey:`thm-submission-email/${eventId}`});
    if(sent?.error||typeof sent?.data?.id!=="string"||!sent.data.id
      ||sent.data.id.length>200||/[\p{Cc}]/u.test(sent.data.id)){
      await finish(supabase,eventId,"uncertain");
      return result("needs_review");
    }
    providerId=sent.data.id;
    return result(await finish(supabase,eventId,"accepted",providerId)?"accepted":"needs_review");
  } catch {
    if(eventId){
      // A failure after dispatch may have been accepted by the provider.
      // Never automatically retry it, even if a transport error is reported.
      if(providerStarted){
        await finish(supabase,eventId,providerId?"accepted":"uncertain",providerId);
        return result("needs_review");
      }
      return result(await finish(supabase,eventId,"failed")?"failed_before_send":"needs_review");
    }
    return result("failed_before_send");
  }
}
