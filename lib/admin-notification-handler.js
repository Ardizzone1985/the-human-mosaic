import { createClient } from "@supabase/supabase-js";
import { certificateAdminRequestError } from "./certificate-admin-auth.js";
import { UUID_PATTERN } from "./certificate-record.js";
import { REJECTION_REASONS } from "./submission-email-templates.js";
import { sendSubmissionNotification } from "./submission-notifications.js";

export function adminNotificationHandler(kind) {
  return async function handler(req,res) {
    res.setHeader("Cache-Control","private, no-store");
    const denied=certificateAdminRequestError(req);
    if(denied){
      if(denied.status===405)res.setHeader("Allow","POST");
      return res.status(denied.status).json({success:false,error:denied.error});
    }
    const body=req.body;
    const allowed=["submissionId","expectedReviewVersion","requestId",...(kind==="rejected"?["historicalReason"]:[])];
    if(!body||typeof body!=="object"||Array.isArray(body)
      ||Object.keys(body).some(k=>!allowed.includes(k))
      ||typeof body.submissionId!=="string"||!UUID_PATTERN.test(body.submissionId)
      ||!Number.isInteger(body.expectedReviewVersion)||body.expectedReviewVersion<0
      ||typeof body.requestId!=="string"||!UUID_PATTERN.test(body.requestId)
      ||(body.historicalReason!=null&&!REJECTION_REASONS.has(body.historicalReason))){
      return res.status(400).json({success:false,error:"Invalid notification request"});
    }
    try{
      const supabase=createClient(process.env.SUPABASE_URL,process.env.SUPABASE_SERVICE_ROLE_KEY,{
        auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false},
      });
      const {status}=await sendSubmissionNotification({
        supabase,submissionId:body.submissionId,expectedReviewVersion:body.expectedReviewVersion,
        kind,mode:"manual",requestId:body.requestId,historicalReason:body.historicalReason??null,
      });
      if(status==="accepted"||status==="already_accepted"){
        return res.status(200).json({success:true,notificationStatus:status});
      }
      const code=["ineligible","invalid","needs_review"].includes(status)?409:503;
      return res.status(code).json({success:false,notificationStatus:status,
        error:status==="needs_review"?"Notification not confirmed; review its status before resending.":"Notification unavailable. Review the current submission and try only if appropriate."});
    }catch{
      return res.status(503).json({success:false,notificationStatus:"needs_review",error:"Notification not confirmed; review before resending."});
    }
  };
}
