import crypto from "crypto";
import { createClient } from "@supabase/supabase-js";
import { sendSubmissionNotification } from "../lib/submission-notifications.js";
import { validCertificateAdminSession, certificateAdminRequestError } from "../lib/certificate-admin-auth.js";

function createAdminToken() {
  const secret = process.env.ADMIN_SESSION_SECRET;

  if (!secret) {
    throw new Error("Missing ADMIN_SESSION_SECRET");
  }

  const issuedAt = Date.now().toString();

  const signature = crypto
    .createHmac("sha256", secret)
    .update(issuedAt)
    .digest("hex");

  return `${issuedAt}.${signature}`;
}

function getAdminTokenFromRequest(req) {
  const cookieHeader = req.headers.cookie || "";

  const cookies = cookieHeader
    .split(";")
    .map((cookie) => cookie.trim())
    .filter(Boolean);

  const adminCookie = cookies.find((cookie) =>
    cookie.startsWith("thm_admin_session=")
  );

  if (!adminCookie) {
    return null;
  }

  return adminCookie.substring("thm_admin_session=".length);
}

function verifyAdminToken(token) {
  const secret = process.env.ADMIN_SESSION_SECRET;

  if (!secret || !token) {
    return false;
  }

  const separatorIndex = token.indexOf(".");

  if (separatorIndex === -1) {
    return false;
  }

  const issuedAt = token.substring(0, separatorIndex);
  const receivedSignature = token.substring(separatorIndex + 1);

  if (!issuedAt || !receivedSignature) {
    return false;
  }

  const timestamp = Number(issuedAt);

  if (!Number.isFinite(timestamp)) {
    return false;
  }

  const maxAge = 8 * 60 * 60 * 1000;

  if (Date.now() - timestamp > maxAge || timestamp > Date.now()) {
    return false;
  }

  const expectedSignature = crypto
    .createHmac("sha256", secret)
    .update(issuedAt)
    .digest("hex");

  const receivedBuffer = Buffer.from(receivedSignature, "hex");
  const expectedBuffer = Buffer.from(expectedSignature, "hex");

  if (receivedBuffer.length !== expectedBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(receivedBuffer, expectedBuffer);
}

function getSupabaseAdmin() {
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error("Missing Supabase environment variables");
  }

  return createClient(supabaseUrl, serviceRoleKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
  });
}

export default async function handler(req, res) {
  try {
    
    // ---------------------------------------------------------
    // POST ?action=review-submission
    // Atomic administrative decision; notification is a separate step.
    // Preview deployments may share LIVE Supabase, so writes fail closed.
    // ---------------------------------------------------------
    if (req.query?.action === "review-submission") {
      res.setHeader("Cache-Control", "no-store");

      if (req.method !== "POST") {
        res.setHeader("Allow", "POST");
        return res.status(405).json({ success: false, error: "Method not allowed" });
      }

      if (process.env.VERCEL_ENV !== "production") {
        return res.status(503).json({
          success: false, error: "Submission review unavailable in this environment",
        });
      }

      const token = getAdminTokenFromRequest(req);
      if (!token || !/^\d{13}\.[0-9a-f]{64}$/.test(token) || !verifyAdminToken(token)) {
        return res.status(401).json({ success: false, error: "Unauthorized" });
      }

      const host = req.headers.host;
      const origin = req.headers.origin;
      if (!["www.thehumanmosaic.art", "thehumanmosaic.art"].includes(host)
          || origin !== `https://${host}`) {
        return res.status(403).json({ success: false, error: "Invalid origin" });
      }

      const contentType = String(req.headers["content-type"] || "")
        .split(";")[0].trim().toLowerCase();
      if (contentType !== "application/json") {
        return res.status(415).json({ success: false, error: "Unsupported content type" });
      }

      const body = req.body;
      const permittedKeys = new Set([
        "submissionId", "expectedReviewVersion", "decision", "rejectionReason",
      ]);
      if (!body || typeof body !== "object" || Array.isArray(body)
          || Object.keys(body).some(key => !permittedKeys.has(key))) {
        return res.status(400).json({ success: false, error: "Invalid review request" });
      }

      const { submissionId, expectedReviewVersion, decision } = body;
      const rejectionReason = body.rejectionReason === undefined ? null : body.rejectionReason;
      const rejectionReasons = new Set([
        "The image does not comply with The Human Mosaic Community Guidelines.",
        "The image does not match the selected room or theme.",
        "The image quality is too low, blurry, or unsuitable for display.",
        "The image contains content that cannot be accepted for publication.",
      ]);

      if (typeof submissionId !== "string"
          || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(submissionId)
          || !Number.isInteger(expectedReviewVersion)
          || expectedReviewVersion < 0 || expectedReviewVersion >= 2147483647
          || !["approve", "reject"].includes(decision)
          || (decision === "approve" && rejectionReason !== null)
          || (decision === "reject" && !rejectionReasons.has(rejectionReason))) {
        return res.status(400).json({ success: false, error: "Invalid review data" });
      }

      let supabase;
      let result;
      let error;
      try {
        supabase = getSupabaseAdmin();
        const rpcResult = await supabase.rpc("admin_review_app_submission", {
          p_submission_id: submissionId,
          p_expected_review_version: expectedReviewVersion,
          p_decision: decision,
          p_rejection_reason: rejectionReason,
        });
        result = rpcResult?.data;
        error = rpcResult?.error;
      } catch {
        error = true;
      }

      if (error || !result || typeof result !== "object" || Array.isArray(result)) {
        console.error("Submission review result not confirmed");
        return res.status(500).json({
          success: false, error: "Review not confirmed. Refresh before retrying.",
        });
      }

      if (result.outcome === "not_found") {
        return res.status(404).json({ success: false, error: "Submission not found" });
      }
      if (result.outcome === "conflict") {
        return res.status(409).json({
          success: false, error: "Submission changed or its position is not eligible. Refresh and review.",
        });
      }
      if (result.outcome === "invalid") {
        return res.status(400).json({ success: false, error: "Invalid review data" });
      }

      const expectedStatus = decision === "approve" ? "approved" : "rejected";
      const validApprovalDate = typeof result.approved_at === "string"
        && Number.isFinite(Date.parse(result.approved_at));
      if (result.outcome !== "updated"
          || result.submission_id !== submissionId
          || result.approval_status !== expectedStatus
          || result.review_version !== expectedReviewVersion + 1
          || typeof result.slot_code !== "string" || !result.slot_code
          || (decision === "approve" ? !validApprovalDate
            : !(result.approved_at === null || validApprovalDate))) {
        console.error("Submission review returned an unexpected result");
        return res.status(500).json({
          success: false, error: "Review not confirmed. Refresh before retrying.",
        });
      }

      // Review already committed. Notification failure cannot undo the decision.
      let notificationStatus = "needs_review";
      try {
        const notification = await sendSubmissionNotification({
          supabase, submissionId, expectedReviewVersion: result.review_version,
          kind: expectedStatus,
        });
        notificationStatus = notification.status;
      } catch {
        // The committed decision remains confirmed.
      }
      return res.status(200).json({
        success: true,
        submission: {
          submission_id: result.submission_id,
          approval_status: result.approval_status,
          review_version: result.review_version,
          approved_at: result.approved_at,
          slot_code: result.slot_code,
        },
        notificationStatus,
      });
    }

    // POST ?action=delete-submission
    // Database removal and position disposition are committed atomically.
    // Storage cleanup is a separate, durable, explicitly reported obligation.
    if (req.query?.action === "delete-submission") {
      res.setHeader("Cache-Control", "private, no-store");
      const denied = certificateAdminRequestError(req);
      if (denied) {
        if (denied.status === 405) res.setHeader("Allow", "POST");
        return res.status(denied.status).json({success:false,error:denied.error});
      }
      const body = req.body;
      const keys = ["submissionId","expectedReviewVersion","requestId","removalReason","confirmPermanentRemoval"];
      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
      if (!body || typeof body !== "object" || Array.isArray(body) ||
          Object.keys(body).length !== keys.length || Object.keys(body).some(k => !keys.includes(k)) ||
          typeof body.submissionId !== "string" || !uuid.test(body.submissionId) ||
          typeof body.requestId !== "string" || !uuid.test(body.requestId) ||
          !Number.isInteger(body.expectedReviewVersion) || body.expectedReviewVersion < 0 ||
          body.expectedReviewVersion >= 2147483647 ||
          !["verified_participant_request","authorized_administrative_removal"].includes(body.removalReason) ||
          body.confirmPermanentRemoval !== true) {
        return res.status(400).json({success:false,error:"Invalid permanent removal request"});
      }
      try {
        const supabase = getSupabaseAdmin();
        const response = await supabase.rpc("admin_delete_app_submission", {
          p_submission_id:body.submissionId,
          p_expected_review_version:body.expectedReviewVersion,
          p_request_id:body.requestId,
          p_removal_reason:body.removalReason,
          p_confirm_permanent_removal:true
        });
        if (response?.error || !response?.data || typeof response.data !== "object" || Array.isArray(response.data)) {
          throw new Error("Removal not confirmed");
        }
        const result = response.data;
        if (result.outcome === "not_found") return res.status(404).json({success:false,error:"Submission not found. Check the original request."});
        if (result.outcome === "conflict") return res.status(409).json({success:false,error:"Submission or removal request changed. Refresh and verify."});
        if (result.outcome === "invalid") return res.status(400).json({success:false,error:"Invalid permanent removal request"});
        if (!["removed","already_removed"].includes(result.outcome) ||
            result.submission_id !== body.submissionId || result.request_id !== body.requestId ||
            result.review_version !== body.expectedReviewVersion ||
            !Number.isSafeInteger(result.released_slots) || result.released_slots < 0 ||
            !Number.isSafeInteger(result.held_slots) || result.held_slots < 0 ||
            typeof result.slots_need_review !== "boolean" ||
            (result.held_slots > 0 && !result.slots_need_review) ||
            (result.slots_need_review && result.released_slots !== 0) ||
            !["not_present","pending","shared","needs_review","removed"].includes(result.storage_status) ||
            typeof result.notification_needs_review !== "boolean") {
          throw new Error("Removal response not confirmed");
        }
        return res.status(200).json({success:true,removal:{
          outcome:result.outcome,submissionId:result.submission_id,requestId:result.request_id,
          reviewVersion:result.review_version,releasedSlots:result.released_slots,heldSlots:result.held_slots,
          slotsNeedReview:result.slots_need_review,storageStatus:result.storage_status,
          notificationNeedsReview:result.notification_needs_review
        }});
      } catch {
        // Never repeat automatically: commit may have succeeded before
        // response loss. The same request UUID is safe to check again.
        return res.status(503).json({success:false,error:"Removal not confirmed. Retain the original request ID and verify before retrying."});
      }
    }

    // POST ?action=cleanup-submission-image
    // Separate durable operation: never accept a file path, bucket or version
    // from a browser. Never fall back to a path-only delete.
    if (req.query?.action === "cleanup-submission-image") {
      res.setHeader("Cache-Control", "private, no-store");
      const denied = certificateAdminRequestError(req);
      if (denied) {
        if (denied.status === 405) res.setHeader("Allow", "POST");
        return res.status(denied.status).json({success:false,error:denied.error});
      }
      const body = req.body;
      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
      const keys = ["submissionId","requestId"];
      if (!body || typeof body !== "object" || Array.isArray(body) ||
          Object.keys(body).length !== keys.length || Object.keys(body).some(k => !keys.includes(k)) ||
          typeof body.submissionId !== "string" || !uuid.test(body.submissionId) ||
          typeof body.requestId !== "string" || !uuid.test(body.requestId)) {
        return res.status(400).json({success:false,error:"Invalid image cleanup request"});
      }
      const identity = result => result && typeof result === "object" && !Array.isArray(result) &&
          result.request_id === body.requestId && result.submission_id === body.submissionId;
      const reply = (state, outcome=state) => res.status(200).json({success:true,cleanup:{
        requestId:body.requestId,submissionId:body.submissionId,storageStatus:state,outcome
      }});
      try {
        const supabase = getSupabaseAdmin();
        const attemptId = crypto.randomUUID();
        const args = {p_submission_id:body.submissionId,p_request_id:body.requestId,p_attempt_id:attemptId};
        const claim = await supabase.rpc("claim_removed_image_cleanup",args);
        if (claim?.error || !claim?.data) throw new Error("Claim unconfirmed");
        const result = claim.data;
        if (result.outcome === "not_found") return res.status(404).json({success:false,error:"Removal request not found"});
        if (result.outcome === "conflict") return res.status(409).json({success:false,error:"Removal request identity mismatch"});
        if (result.outcome === "invalid") return res.status(400).json({success:false,error:"Invalid image cleanup request"});
        if (!identity(result)) throw new Error("Cleanup identity not confirmed");
        if (["not_present","shared","needs_review","removed"].includes(result.outcome) &&
            result.storage_status === result.outcome) return reply(result.storage_status);
        if (result.outcome === "in_progress" && result.storage_status === "pending") return reply("pending","in_progress");
        if (result.outcome !== "claimed" || result.storage_status !== "pending" || result.attempt_id !== attemptId ||
            typeof result.object_id !== "string" || !uuid.test(result.object_id) ||
            typeof result.object_version !== "string" || !/^[A-Za-z0-9._-]{1,200}$/.test(result.object_version) ||
            typeof result.image_file_name !== "string" || result.image_file_name.length > 500 ||
            !/^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/.test(result.image_file_name) ||
            result.image_file_name.includes("..")) throw new Error("Claimed object identity not confirmed");
        // Requires supabase-js >= 2.116.0 (version-specific deletion support).
        // If a file changed after claim, deletion can only target the saved
        // version. Never retry by path and never accept metadata absence alone.
        let providerConfirmed = false;
        try {
          const deleted = await supabase.storage.from("images").remove([
            {path:result.image_file_name,versionId:result.object_version}
          ]);
          const item = Array.isArray(deleted?.data) && deleted.data.length === 1 ? deleted.data[0] : null;
          providerConfirmed = !deleted?.error && !!item &&
            item.id === result.object_id && item.name === result.image_file_name &&
            (!Object.hasOwn(item,"version") || item.version === result.object_version) &&
            (!Object.hasOwn(item,"versionId") || item.versionId === result.object_version);
        } catch { /* Unknown provider outcome; never repeat automatically. */ }
        const finished = await supabase.rpc("finish_removed_image_cleanup",{
          ...args,p_provider_confirmed:providerConfirmed
        });
        if (finished?.error || !identity(finished?.data) ||
            !["removed","needs_review"].includes(finished.data.storage_status) ||
            finished.data.outcome !== finished.data.storage_status ||
            (finished.data.storage_status === "removed" && !providerConfirmed)) {
          throw new Error("Cleanup finalization not confirmed");
        }
        return reply(finished.data.storage_status);
      } catch {
        return res.status(503).json({success:false,error:"Image cleanup not confirmed. Retain the original removal request ID and check its status."});
      }
    }

    // POST ?action=reconcile-withdrawn-slot
    // Act only on the exact original removal request. The service-only RPC
    // derives the held position and revalidates the signed expiry, identity
    // and absence of competing checkout/payment history under row locks.
    if (req.query?.action === "reconcile-withdrawn-slot") {
      res.setHeader("Cache-Control", "private, no-store");
      const denied = certificateAdminRequestError(req);
      if (denied) {
        if (denied.status === 405) res.setHeader("Allow","POST");
        return res.status(denied.status).json({success:false,error:denied.error});
      }
      const body = req.body;
      const uuid = value => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
      const keys = ["submissionId","requestId","reconciliationId","confirmRelease"];
      if (Object.keys(req.query).some(k => k !== "action") ||
          !body || typeof body !== "object" || Array.isArray(body) ||
          Object.keys(body).length !== keys.length || Object.keys(body).some(k => !keys.includes(k)) ||
          !uuid(body.submissionId) || !uuid(body.requestId) || !uuid(body.reconciliationId) ||
          body.confirmRelease !== true) {
        return res.status(400).json({success:false,error:"Invalid position reconciliation request"});
      }
      const identity = {submissionId:body.submissionId,requestId:body.requestId,reconciliationId:body.reconciliationId};
      try {
        const db = getSupabaseAdmin();
        const response = await db.rpc("reconcile_expired_withdrawn_slot",{
          p_submission_id:body.submissionId,p_request_id:body.requestId,
          p_reconciliation_id:body.reconciliationId,p_confirm_release:true
        });
        if (response?.error || !response?.data || typeof response.data !== "object" || Array.isArray(response.data)) throw new Error("Unconfirmed reconciliation");
        const r = response.data;
        if (r.outcome === "not_found") return res.status(404).json({success:false,error:"Removal request not found"});
        if (r.outcome === "conflict") return res.status(409).json({success:false,error:"Reconciliation request conflict. Check the original journal."});
        if (r.outcome === "invalid") return res.status(400).json({success:false,error:"Invalid reconciliation request"});
        const blockedReasons = ["manual_review_required","hold_missing","slot_identity_changed","awaiting_verified_expiry",
          "checkout_identity_changed","other_checkout_history","payment_history_exists","submission_reference_exists"];
        if (r.outcome === "blocked" && blockedReasons.includes(r.reason)) {
          return res.status(409).json({success:false,reconciliation:{...identity,outcome:"blocked",reason:r.reason}});
        }
        if (!["released","already_released"].includes(r.outcome) ||
            r.submission_id !== body.submissionId || r.request_id !== body.requestId ||
            r.reconciliation_id !== body.reconciliationId || r.resolved_held_slots !== 1) {
          throw new Error("Unconfirmed release");
        }
        return res.status(200).json({success:true,reconciliation:{...identity,outcome:r.outcome,resolvedHeldSlots:1}});
      } catch {
        return res.status(503).json({success:false,error:"Position release not confirmed. Retain the original reconciliation ID and check the journal."});
      }
    }

    // GET ?action=submission-removal-journal
    // Private read-only projection of the durable removal ledger. No file
    // paths, storage object IDs, reservation history or participant details.
    if (req.query?.action === "submission-removal-journal") {
      res.setHeader("Cache-Control", "private, no-store");
      if (req.method !== "GET") {
        res.setHeader("Allow", "GET");
        return res.status(405).json({success:false,error:"Method not allowed"});
      }
      if (process.env.VERCEL_ENV !== "production") {
        return res.status(503).json({success:false,error:"Removal journal unavailable in this environment"});
      }
      if (!validCertificateAdminSession(req)) return res.status(401).json({success:false,error:"Unauthorized"});
      const host = req.headers?.host;
      if (!["www.thehumanmosaic.art","thehumanmosaic.art"].includes(host) ||
          (req.headers?.origin !== undefined && req.headers.origin !== "https://" + host)) {
        return res.status(403).json({success:false,error:"Invalid origin"});
      }
      const uuid = value => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
      const {requestId,after} = req.query;
      if (Object.keys(req.query).some(k => !["action","requestId","after"].includes(k)) ||
          (requestId !== undefined && !uuid(requestId)) ||
          (after !== undefined && !uuid(after)) ||
          (requestId !== undefined && after !== undefined)) {
        return res.status(400).json({success:false,error:"Invalid removal journal query"});
      }
      try {
        const db = getSupabaseAdmin();
        const fields = "request_id,submission_id,review_version,removal_reason,removed_at,released_slots,held_slots,slots_need_review,storage_status,storage_cleanup_started_at,notification_needs_review,expiry_reconciliation_eligible,submission_deletion_slot_events(request_id,slot_id,disposition,verified_expiry_at,resolution_request_id,resolved_at)";
        let query = db.from("submission_deletion_events").select(fields);
        const pageSize = 50;
        if (requestId !== undefined) query = query.eq("request_id",requestId).limit(2);
        else {
          query = query.order("request_id",{ascending:true});
          if (after !== undefined) query = query.gt("request_id",after);
          query = query.limit(pageSize+1);
        }
        const {data,error} = await query;
        if (error || !Array.isArray(data) || data.length > (requestId !== undefined ? 1 : pageSize+1)) throw new Error("Unconfirmed journal");
        const checked = [];
        const seen = new Set();
        let previous = after;
        for (const row of data) {
          if (!row || !uuid(row.request_id) || !uuid(row.submission_id) ||
              (requestId !== undefined && row.request_id !== requestId) ||
              seen.has(row.submission_id) || (previous !== undefined && row.request_id <= previous) ||
              !Number.isInteger(row.review_version) || row.review_version < 0 || row.review_version >= 2147483647 ||
              !["verified_participant_request","authorized_administrative_removal"].includes(row.removal_reason) ||
              typeof row.removed_at !== "string" || !Number.isFinite(Date.parse(row.removed_at)) ||
              !Number.isSafeInteger(row.released_slots) || row.released_slots < 0 ||
              !Number.isSafeInteger(row.held_slots) || row.held_slots < 0 ||
              typeof row.slots_need_review !== "boolean" ||
              (row.held_slots > 0 && !row.slots_need_review) ||
              (row.slots_need_review && row.released_slots !== 0) ||
              !["not_present","pending","shared","needs_review","removed"].includes(row.storage_status) ||
              !(row.storage_cleanup_started_at === null ||
                (typeof row.storage_cleanup_started_at === "string" && Number.isFinite(Date.parse(row.storage_cleanup_started_at)))) ||
              typeof row.notification_needs_review !== "boolean") throw new Error("Invalid journal record");
          // One embedded FK read gives the original and current hold states
          // from a single database statement/snapshot. No child slot IDs
          // or original checkout/payment identifiers leave the server.
          const children = row.submission_deletion_slot_events;
          const timestampOrNull = v => v === null || (typeof v === "string" && Number.isFinite(Date.parse(v)));
          if (typeof row.expiry_reconciliation_eligible !== "boolean" ||
              !Number.isSafeInteger(row.released_slots + row.held_slots) ||
              !Array.isArray(children) || children.length !== row.released_slots + row.held_slots ||
              (row.expiry_reconciliation_eligible &&
                (row.held_slots !== 1 || row.released_slots !== 0 || !row.slots_need_review))) throw new Error("Invalid hold summary");
          let originalReleased = 0, originalHeld = 0, activeHeld = 0, resolvedHeld = 0;
          let verifiedExpiryRecorded = false, reconciliationId = null;
          const slotIds = new Set();
          for (const child of children) {
            if (!child || child.request_id !== row.request_id || !uuid(child.slot_id) ||
                slotIds.has(child.slot_id) ||
                !["held","released"].includes(child.disposition) ||
                !timestampOrNull(child.verified_expiry_at) || !timestampOrNull(child.resolved_at) ||
                !(child.resolution_request_id === null || uuid(child.resolution_request_id)) ||
                (child.resolved_at === null) !== (child.resolution_request_id === null)) throw new Error("Invalid slot event");
            slotIds.add(child.slot_id);
            if (child.disposition === "released") {
              if (child.verified_expiry_at !== null || child.resolved_at !== null) throw new Error("Invalid released event");
              originalReleased++;
            } else {
              originalHeld++;
              if (child.verified_expiry_at !== null) verifiedExpiryRecorded = true;
              if (child.resolved_at === null) activeHeld++;
              else {
                if (child.verified_expiry_at === null || !row.expiry_reconciliation_eligible ||
                    Date.parse(child.resolved_at) < Date.parse(child.verified_expiry_at) || reconciliationId !== null) {
                  throw new Error("Invalid resolved hold");
                }
                resolvedHeld++;
                reconciliationId = child.resolution_request_id;
              }
            }
          }
          if (originalReleased !== row.released_slots || originalHeld !== row.held_slots ||
              activeHeld + resolvedHeld !== row.held_slots) throw new Error("Hold counts not confirmed");
          const reconciliationState = resolvedHeld === 1 ? "resolved" :
            row.expiry_reconciliation_eligible ? (verifiedExpiryRecorded ? "eligible_for_check" : "awaiting_expiry") :
              row.slots_need_review ? "manual_review" : "not_applicable";
          previous = row.request_id;
          seen.add(row.submission_id);
          checked.push({
            requestId:row.request_id,submissionId:row.submission_id,reviewVersion:row.review_version,
            removalReason:row.removal_reason,removedAt:row.removed_at,releasedSlots:row.released_slots,
            heldSlots:row.held_slots,slotsNeedReview:row.slots_need_review,storageStatus:row.storage_status,
            activeHeldSlots:activeHeld,resolvedHeldSlots:resolvedHeld,expiryReconciliationEligible:row.expiry_reconciliation_eligible,
            verifiedExpiryRecorded,reconciliationState,reconciliationId,
            cleanupAttemptStarted:row.storage_cleanup_started_at !== null,
            notificationNeedsReview:row.notification_needs_review
          });
        }
        const removals = checked.slice(0,pageSize);
        const nextAfter = checked.length > pageSize ? removals.at(-1).requestId : null;
        return res.status(200).json({success:true,requestId:requestId??null,after:after??null,removals,nextAfter});
      } catch {
        return res.status(503).json({success:false,error:"Removal journal unavailable. Do not infer completion."});
      }
    }

    // GET ?action=submission-notification-status
    // Read-only, authenticated, current review version only. The ledger may
    // contain an older unresolved attempt, so prioritize it over the latest row.
    if (req.query?.action === "submission-notification-status") {
      res.setHeader("Cache-Control", "private, no-store");
      if (req.method !== "GET") {
        res.setHeader("Allow", "GET");
        return res.status(405).json({success:false,error:"Method not allowed"});
      }
      if (process.env.VERCEL_ENV !== "production") {
        return res.status(503).json({success:false,error:"Notification status unavailable in this environment"});
      }
      if (!validCertificateAdminSession(req)) {
        return res.status(401).json({success:false,error:"Unauthorized"});
      }
      const host = req.headers?.host;
      if (!["www.thehumanmosaic.art","thehumanmosaic.art"].includes(host) ||
          (req.headers?.origin !== undefined && req.headers.origin !== "https://" + host)) {
        return res.status(403).json({success:false,error:"Invalid origin"});
      }
      const id = req.query.submissionId;
      const rawVersion = req.query.expectedReviewVersion;
      if (Object.keys(req.query).some(k => !["action","submissionId","expectedReviewVersion"].includes(k)) ||
          typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id) ||
          typeof rawVersion !== "string" || !/^(0|[1-9][0-9]{0,9})$/.test(rawVersion) ||
          Number(rawVersion) >= 2147483647) {
        return res.status(400).json({success:false,error:"Invalid notification status request"});
      }
      const version = Number(rawVersion);
      try {
        const supabase = getSupabaseAdmin();
        const getCurrent = () => supabase.from("submissions")
          .select("submission_id,review_version,approval_status").eq("submission_id",id).maybeSingle();
        const current = await getCurrent();
        if (current.error) throw new Error("Read unavailable");
        if (!current.data || current.data.submission_id !== id || current.data.review_version !== version ||
            !["pending","approved","rejected"].includes(current.data.approval_status)) {
          return res.status(409).json({success:false,error:"Submission changed. Refresh and review."});
        }
        const kinds = current.data.approval_status === "pending"
          ? ["submitted","replacement_submitted"] : [current.data.approval_status];
        const events = () => supabase.from("submission_notification_events")
          .select("event_id,submission_id,review_version,kind,state,created_at")
          .eq("submission_id",id).eq("review_version",version).in("kind",kinds)
          .order("created_at",{ascending:false}).order("event_id",{ascending:false});
        const unresolved = await events().in("state",["sending","uncertain"]).limit(1).maybeSingle();
        if (unresolved.error) throw new Error("Read unavailable");
        const selected = unresolved.data ? unresolved : await events().limit(1).maybeSingle();
        if (selected.error) throw new Error("Read unavailable");
        // Do not surface a ledger snapshot for a review that changed during the read.
        const final = await getCurrent();
        if (final.error) throw new Error("Read unavailable");
        if (!final.data || final.data.submission_id !== id || final.data.review_version !== version ||
            final.data.approval_status !== current.data.approval_status) {
          return res.status(409).json({success:false,error:"Submission changed. Refresh and review."});
        }
        const e = selected.data;
        if (e !== null && (!e || e.submission_id !== id || e.review_version !== version ||
            typeof e.event_id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(e.event_id) ||
            !kinds.includes(e.kind) || !["sending","uncertain","accepted","failed"].includes(e.state))) {
          throw new Error("Unexpected ledger data");
        }
        return res.status(200).json({success:true,submissionId:id,reviewVersion:version,
          event:e === null ? null : {event_id:e.event_id,kind:e.kind,state:e.state}});
      } catch {
        return res.status(503).json({success:false,error:"Notification status not confirmed"});
      }
    }

    // Retired Manual Entry endpoints: return 410 without any database access.
    const disabledManualActions = new Set([
      "manual-gallery-v2-check",
      "manual-gallery-v2-ready",
      "manual-gallery-v2-slots",
      "manual-gallery-v2-prepare",
      "manual-gallery-v2-validate",
      "manual-gallery-v2-upload-url",
      "manual-gallery-v2-verify-image",
    ]);

    if (disabledManualActions.has(req.query?.action)) {
      return res.status(410).json({
        success: false,
        error: "Manual Entry has been permanently discontinued",
      });
    }

    // ---------------------------------------------------------
    // STEP GC-ADMIN-1 — Gallery activation, admin-confirmed and result-verified.
    // OFF by default. Requires explicit server flag AND confirmation.
    // ---------------------------------------------------------
    if (req.method === "POST" && req.query?.action === "gallery-capacity-activate") {
      const token = getAdminTokenFromRequest(req);
      if (!verifyAdminToken(token)) {
        return res.status(401).json({ success: false, error: "Unauthorized" });
      }

      // Reject cross-origin or origin-less browser requests for this write endpoint.
      // The admin UI calls this endpoint from the same HTTPS origin.
      const requestOrigin = req.headers.origin;
      const requestHost = req.headers.host;
      if (
        typeof requestOrigin !== "string" ||
        typeof requestHost !== "string" ||
        requestOrigin !== `https://${requestHost}`
      ) {
        return res.status(403).json({ success: false, error: "Invalid request origin" });
      }

      const { room, section, view, confirmation } = req.body || {};
      const sectionNumber = Number(section);
      const viewNumber = Number(view);
      const validSection =
        (typeof section === "number" && Number.isSafeInteger(section)) ||
        (typeof section === "string" && /^[1-9]\d*$/.test(section));
      const validView =
        (typeof view === "number" && Number.isSafeInteger(view)) ||
        (typeof view === "string" && /^[1-5]$/.test(view));

      if (
        typeof room !== "string" || !["Identity", "Love", "Creativity"].includes(room) ||
        !validSection || !Number.isSafeInteger(sectionNumber) ||
        sectionNumber < 1 || sectionNumber > 1667 ||
        !validView || !Number.isSafeInteger(viewNumber) ||
        viewNumber < 1 || viewNumber > (sectionNumber === 1667 ? 4 : 5)
      ) {
        return res.status(400).json({ success: false, error: "Invalid gallery activation parameters" });
      }

      // Validate exact Admin confirmation before checking the global LIVE switch.
      // This must be supplied in the request body, not just confirmed in the UI.
      const expectedConfirmation = `${room} S${sectionNumber} V${viewNumber}`;
      if (confirmation !== expectedConfirmation) {
        return res.status(400).json({
          success: false,
          error: "Exact server-side activation confirmation is required"
        });
      }


      // Keep this global safety switch OFF during deployment verification.
      // Default behavior preserves the previously tested HTTP 423 handshake.
      if (process.env.GALLERY_VIEW_ACTIVATION_ENABLED !== "true") {
        return res.status(423).json({
          success: false,
          mode: "activation-disabled",
          room,
          sectionNumber,
          viewNumber,
          expectedSlots: 120,
          error: "Gallery activation is not enabled. No slots were created or modified."
        });
      }

      // STEP GC-SEQ-1: fail closed unless the immediately preceding View
      // in THIS Room is complete. This is a preliminary server check;
      // the SQL activation RPC must independently enforce the sequence
      // atomically before LIVE activation is ever enabled.
      const predecessorSection = viewNumber > 1 ? sectionNumber : sectionNumber - 1;
      const predecessorView = viewNumber > 1 ? viewNumber - 1 : 5;
      if (predecessorSection < 1) {
        return res.status(409).json({
          success: false,
          error: "Initial View activation requires a separate provisioning procedure"
        });
      }

      const supabase = getSupabaseAdmin();
      const predecessorPrefix = `${room}-S${predecessorSection}-V${predecessorView}-`;
      const { data: predecessorSlots, error: predecessorError } = await supabase
        .from("slots")
        .select("slot_code, wall, section_number, view_number")
        .eq("room", room)
        .eq("section_number", predecessorSection)
        .eq("view_number", predecessorView)
        .limit(121);

      if (predecessorError) {
        console.error("Gallery sequence inspection failed:", predecessorError);
        return res.status(500).json({ success: false, error: "Unable to verify preceding View" });
      }

      const precedingWalls = ["Front Wall", "Left Wall", "Right Wall"];
      const precedingCodes = new Set((predecessorSlots || []).map(s => s.slot_code));
      const precedingComplete =
        (predecessorSlots || []).length === 120 &&
        precedingCodes.size === 120 &&
        (predecessorSlots || []).every(s =>
          s.slot_code.startsWith(predecessorPrefix) &&
          s.section_number === predecessorSection &&
          s.view_number === predecessorView &&
          precedingWalls.includes(s.wall)
        ) &&
        precedingWalls.every(wall =>
          predecessorSlots.filter(s => s.wall === wall).length === 40
        );

      if (!precedingComplete) {
        return res.status(409).json({
          success: false,
          mode: "gallery-sequence-blocked",
          error: `Activate ${room} S${predecessorSection} V${predecessorView} first; preceding View is not complete`
        });
      }

      // SQL RPC independently enforces sequence and atomic insertion.
      const { data, error } = await supabase.rpc("admin_activate_gallery_view", {
        p_room: room,
        p_section_number: sectionNumber,
        p_view_number: viewNumber
      });
      if (error) {
        console.error("Gallery activation RPC failed:", error);
        return res.status(409).json({
          success: false,
          error: "Gallery activation failed; check server logs before retrying"
        });
      }

      // Validate every documented RPC result field before reporting success.
      // An unexpected result requires a read-only database inspection before retry.
      const result = data;
      const verifiedResult =
        result !== null &&
        typeof result === "object" &&
        !Array.isArray(result) &&
        result.success === true &&
        result.room === room &&
        result.sectionNumber === sectionNumber &&
        result.viewNumber === viewNumber &&
        result.insertedSlots === 120 &&
        result.frontWall === 40 &&
        result.leftWall === 40 &&
        result.rightWall === 40;

      if (!verifiedResult) {
        console.error("Unexpected gallery activation RPC result:", result);
        return res.status(409).json({
          success: false,
          mode: "activation-result-unverified",
          room,
          sectionNumber,
          viewNumber,
          error: "RPC result could not be verified. Inspect slot counts before any retry."
        });
      }

      return res.status(200).json({
        success: true,
        mode: "activation-result",
        room,
        sectionNumber,
        viewNumber,
        result
      });
    }

    // ---------------------------------------------------------
    // GET ?action=gallery-capacity&room=Identity&section=1&view=1
    // Gallery v2 capacity inspection. Admin-only, read-only.
    // ---------------------------------------------------------
    if (req.method === "GET" && req.query?.action === "gallery-capacity") {
      const token = getAdminTokenFromRequest(req);
      if (!verifyAdminToken(token)) {
        return res.status(401).json({ success: false, error: "Unauthorized" });
      }

      const { room, section, view } = req.query || {};
      const validRooms = ["Identity", "Love", "Creativity"];
      const sectionNumber = Number(section);
      const viewNumber = Number(view);

      if (
        typeof room !== "string" || !validRooms.includes(room) ||
        typeof section !== "string" || !/^[1-9]\d*$/.test(section) ||
        !Number.isSafeInteger(sectionNumber) || sectionNumber > 1667 ||
        typeof view !== "string" || !/^[1-5]$/.test(view) ||
        !Number.isSafeInteger(viewNumber)
      ) {
        return res.status(400).json({ success: false, error: "Invalid gallery capacity parameters" });
      }

      const supabase = getSupabaseAdmin();
      const prefix = `${room}-S${sectionNumber}-V${viewNumber}-`;
      const { data, error } = await supabase
        .from("slots")
        .select("slot_code, wall, status, payment_confirmed, section_number, view_number")
        .eq("room", room)
        .like("slot_code", `${prefix}%`)
        .limit(500);

      if (error) {
        console.error("Gallery capacity read error:", error);
        return res.status(500).json({ success: false, error: "Failed to load gallery capacity" });
      }

      const slots = (data || []).filter((slot) =>
        slot.slot_code.startsWith(prefix) &&
        slot.section_number === sectionNumber &&
        slot.view_number === viewNumber
      );
      const walls = ["Front Wall", "Left Wall", "Right Wall"].map((wall) => {
        const items = slots.filter((slot) => slot.wall === wall);
        return {
          wall,
          total: items.length,
          available: items.filter((slot) => slot.status === "available" && slot.payment_confirmed !== true).length,
          reserved: items.filter((slot) => slot.status === "reserved").length,
          submitted: items.filter((slot) => slot.status === "submitted").length,
          paid: items.filter((slot) => slot.payment_confirmed === true).length,
        };
      });

      return res.status(200).json({
        success: true,
        mode: "read-only",
        room,
        sectionNumber,
        viewNumber,
        total: slots.length,
        expected: 120,
        walls,
        warning: (data || []).length === 500 ? "Result limit reached; counts may be incomplete" : null,
      });
    }

    // ---------------------------------------------------------
    // GET ?action=gallery-capacity-preview&room=Identity&section=1&view=2
    // Admin-only preview. Reads slots; never writes to the database.
    // ---------------------------------------------------------
    if (req.method === "GET" && req.query?.action === "gallery-capacity-preview") {
      const token = getAdminTokenFromRequest(req);
      if (!verifyAdminToken(token)) {
        return res.status(401).json({ success: false, error: "Unauthorized" });
      }

      const { room, section, view } = req.query || {};
      const sectionNumber = Number(section);
      const viewNumber = Number(view);
      if (
        typeof room !== "string" || !["Identity", "Love", "Creativity"].includes(room) ||
        typeof section !== "string" || !/^[1-9]\d*$/.test(section) ||
        !Number.isSafeInteger(sectionNumber) || sectionNumber > 1667 ||
        typeof view !== "string" || !/^[1-5]$/.test(view) ||
        !Number.isSafeInteger(viewNumber)
      ) {
        return res.status(400).json({ success: false, error: "Invalid gallery capacity parameters" });
      }

      const supabase = getSupabaseAdmin();
      const prefix = `${room}-S${sectionNumber}-V${viewNumber}-`;
      const [positionResult, codeResult] = await Promise.all([
        supabase.from("slots")
          .select("slot_code, wall, row_number, col_number")
          .eq("room", room)
          .eq("section_number", sectionNumber)
          .eq("view_number", viewNumber)
          .limit(1000),
        supabase.from("slots")
          .select("slot_code")
          .like("slot_code", `${prefix}%`)
          .limit(1000),
      ]);

      if (positionResult.error || codeResult.error) {
        console.error("Gallery capacity preview read error:", positionResult.error || codeResult.error);
        return res.status(500).json({ success: false, error: "Failed to load gallery preview" });
      }
      // Fail closed if a result might be truncated.
      if ((positionResult.data || []).length >= 1000 || (codeResult.data || []).length >= 1000) {
        return res.status(409).json({ success: false, error: "Preview data limit reached; cannot safely assess conflicts" });
      }

      const occupiedPositions = new Set((positionResult.data || []).map(
        (s) => `${s.wall}|${s.row_number}|${s.col_number}`
      ));
      const occupiedCodes = new Set((codeResult.data || []).map((s) => s.slot_code));
      const wallDefinitions = [
        { wall: "Front Wall", code: "F" },
        { wall: "Left Wall", code: "L" },
        { wall: "Right Wall", code: "R" },
      ];
      const walls = wallDefinitions.map(({ wall, code }) => {
        let coordinateConflicts = 0;
        let slotCodeConflicts = 0;
        const examples = [];
        for (let row = 1; row <= 4; row++) {
          for (let col = 1; col <= 10; col++) {
            const slotCode = `${prefix}${code}-R${row}-C${col}`;
            const coordinateConflict = occupiedPositions.has(`${wall}|${row}|${col}`);
            const slotCodeConflict = occupiedCodes.has(slotCode);
            if (coordinateConflict) coordinateConflicts++;
            if (slotCodeConflict) slotCodeConflicts++;
            if ((coordinateConflict || slotCodeConflict) && examples.length < 5) {
              examples.push({ slotCode, coordinateConflict, slotCodeConflict });
            }
          }
        }
        return {
          wall,
          proposedSlots: 40,
          coordinateConflicts,
          slotCodeConflicts,
          exampleFirstCode: `${prefix}${code}-R1-C1`,
          exampleLastCode: `${prefix}${code}-R4-C10`,
          conflictExamples: examples,
        };
      });
      const coordinateConflicts = walls.reduce((sum, w) => sum + w.coordinateConflicts, 0);
      const slotCodeConflicts = walls.reduce((sum, w) => sum + w.slotCodeConflicts, 0);
      return res.status(200).json({
        success: true,
        mode: "read-only-preview",
        room,
        sectionNumber,
        viewNumber,
        proposedSlots: 120,
        coordinateConflicts,
        slotCodeConflicts,
        readyForActivation: coordinateConflicts === 0 && slotCodeConflicts === 0,
        walls,
        message: "Preview only: no slots created or modified",
      });
    }
    
// ---------------------------------------------------------
// STEP 02.6B.1 — Secure Project News read endpoint.
// Admin-only. Read-only. No database modifications.
// ---------------------------------------------------------
if (req.query?.action === "project-news") {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");

    return res.status(405).json({
      success: false,
      error: "Method not allowed",
    });
  }

  const token = getAdminTokenFromRequest(req);

  if (!verifyAdminToken(token)) {
    return res.status(401).json({
      success: false,
      error: "Unauthorized",
    });
  }

  const supabase = getSupabaseAdmin();

  const { data, error } = await supabase
    .from("project_news")
    .select("id, title, message, is_published, created_at")
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(30);

  if (error) {
    console.error("Admin project news read error:", error);

    return res.status(500).json({
      success: false,
      error: "Failed to load project news",
    });
  }

  return res.status(200).json({
    success: true,
    news: data || [],
  });
}

// ---------------------------------------------------------
// STEP 02.6B.3 — Secure Project News create endpoint.
// Admin-only. Explicit publication. Same-origin protection.
// ---------------------------------------------------------
if (req.query?.action === "create-project-news") {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");

    return res.status(405).json({
      success: false,
      error: "Method not allowed",
    });
  }

  const token = getAdminTokenFromRequest(req);

  if (!verifyAdminToken(token)) {
    return res.status(401).json({
      success: false,
      error: "Unauthorized",
    });
  }

  const origin = req.headers.origin;
  const host = req.headers.host;

  if (!host || origin !== `https://${host}`) {
    return res.status(403).json({
      success: false,
      error: "Invalid origin",
    });
  }

  const contentType = String(
    req.headers["content-type"] || ""
  ).split(";")[0].trim().toLowerCase();

  if (contentType !== "application/json") {
    return res.status(415).json({
      success: false,
      error: "Unsupported content type",
    });
  }

  const body = req.body;

  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body)
  ) {
    return res.status(400).json({
      success: false,
      error: "Invalid request body",
    });
  }

  const allowedFields = [
    "title",
    "message",
    "is_published",
  ];

  if (
    Object.keys(body).some(
      key => !allowedFields.includes(key)
    )
  ) {
    return res.status(400).json({
      success: false,
      error: "Unexpected request fields",
    });
  }

  const title =
    typeof body.title === "string"
      ? body.title.trim()
      : "";

  const message =
    typeof body.message === "string"
      ? body.message.trim()
      : "";

  if (!title || title.length > 200) {
    return res.status(400).json({
      success: false,
      error: "Invalid news title",
    });
  }

  if (!message || message.length > 10000) {
    return res.status(400).json({
      success: false,
      error: "Invalid news message",
    });
  }

  if (typeof body.is_published !== "boolean") {
    return res.status(400).json({
      success: false,
      error: "Invalid publication status",
    });
  }

  const supabase = getSupabaseAdmin();

  const { data, error } = await supabase
    .from("project_news")
    .insert({
      title,
      message,
      is_published: body.is_published,
    })
    .select("id, title, message, is_published, created_at")
    .single();

  if (error) {
    console.error("Admin project news create error:", error);

    return res.status(500).json({
      success: false,
      error: "Failed to create project news",
    });
  }

  return res.status(201).json({
    success: true,
    news: data,
  });
}

    // ---------------------------------------------------------
// STEP 02.6B.5 — Secure Project News update endpoint.
// Admin-only. Same-origin protection.
// Preserve publication status and creation date.
// ---------------------------------------------------------
if (req.query?.action === "update-project-news") {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");

    return res.status(405).json({
      success: false,
      error: "Method not allowed",
    });
  }

  const token = getAdminTokenFromRequest(req);

  if (!verifyAdminToken(token)) {
    return res.status(401).json({
      success: false,
      error: "Unauthorized",
    });
  }

  const origin = req.headers.origin;
  const host = req.headers.host;

  if (!host || origin !== `https://${host}`) {
    return res.status(403).json({
      success: false,
      error: "Invalid origin",
    });
  }

  const contentType = String(
    req.headers["content-type"] || ""
  ).split(";")[0].trim().toLowerCase();

  if (contentType !== "application/json") {
    return res.status(415).json({
      success: false,
      error: "Unsupported content type",
    });
  }

  const body = req.body;

  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body)
  ) {
    return res.status(400).json({
      success: false,
      error: "Invalid request body",
    });
  }

  const allowedFields = [
    "id",
    "title",
    "message",
  ];

  if (
    Object.keys(body).some(
      key => !allowedFields.includes(key)
    )
  ) {
    return res.status(400).json({
      success: false,
      error: "Unexpected request fields",
    });
  }

  const id =
    typeof body.id === "string"
      ? body.id.trim()
      : "";

  const validId =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

  if (!validId) {
    return res.status(400).json({
      success: false,
      error: "Invalid news ID",
    });
  }

  const title =
    typeof body.title === "string"
      ? body.title.trim()
      : "";

  const message =
    typeof body.message === "string"
      ? body.message.trim()
      : "";

  if (!title || title.length > 200) {
    return res.status(400).json({
      success: false,
      error: "Invalid news title",
    });
  }

  if (!message || message.length > 10000) {
    return res.status(400).json({
      success: false,
      error: "Invalid news message",
    });
  }

  const supabase = getSupabaseAdmin();

  const { data, error } = await supabase
    .from("project_news")
    .update({
      title,
      message,
    })
    .eq("id", id)
    .select("id, title, message, is_published, created_at")
    .maybeSingle();

  if (error) {
    console.error("Admin project news update error:", error);

    return res.status(500).json({
      success: false,
      error: "Failed to update project news",
    });
  }

  if (!data) {
    return res.status(404).json({
      success: false,
      error: "Project news not found",
    });
  }

  return res.status(200).json({
    success: true,
    news: data,
  });
}

    // ---------------------------------------------------------
// STEP 02.6B.7 — Secure Project News delete endpoint.
// Admin-only. Same-origin protection.
// Delete exactly the requested news and verify the result.
// ---------------------------------------------------------
if (req.query?.action === "delete-project-news") {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");

    return res.status(405).json({
      success: false,
      error: "Method not allowed",
    });
  }

  const token = getAdminTokenFromRequest(req);

  if (!verifyAdminToken(token)) {
    return res.status(401).json({
      success: false,
      error: "Unauthorized",
    });
  }

  const origin = req.headers.origin;
  const host = req.headers.host;

  if (!host || origin !== `https://${host}`) {
    return res.status(403).json({
      success: false,
      error: "Invalid origin",
    });
  }

  const contentType = String(
    req.headers["content-type"] || ""
  ).split(";")[0].trim().toLowerCase();

  if (contentType !== "application/json") {
    return res.status(415).json({
      success: false,
      error: "Unsupported content type",
    });
  }

  const body = req.body;

  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body)
  ) {
    return res.status(400).json({
      success: false,
      error: "Invalid request body",
    });
  }

  const allowedFields = ["id"];

  if (
    Object.keys(body).some(
      key => !allowedFields.includes(key)
    )
  ) {
    return res.status(400).json({
      success: false,
      error: "Unexpected request fields",
    });
  }

  const id =
    typeof body.id === "string"
      ? body.id.trim().toLowerCase()
      : "";

  const validId =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id);

  if (!validId) {
    return res.status(400).json({
      success: false,
      error: "Invalid news ID",
    });
  }

  const supabase = getSupabaseAdmin();

  const { data, error } = await supabase
    .from("project_news")
    .delete()
    .eq("id", id)
    .select("id")
    .maybeSingle();

  if (error) {
    console.error("Admin project news delete error:", error);

    return res.status(500).json({
      success: false,
      error: "Failed to delete project news",
    });
  }

  if (!data) {
    return res.status(404).json({
      success: false,
      error: "Project news not found",
    });
  }

  if (data.id !== id) {
    console.error("Unexpected project news delete result");

    return res.status(500).json({
      success: false,
      error: "Deletion result could not be verified",
    });
  }

  return res.status(200).json({
    success: true,
    deletedNews: {
      id: data.id,
    },
  });
}
    
// ---------------------------------------------------------
// STEP 05.2 — Secure Humanity Impact Donations read endpoint.
// Admin-only. Read-only. No database modifications.
// ---------------------------------------------------------
if (req.query?.action === "impact-donations") {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");

    return res.status(405).json({
      success: false,
      error: "Method not allowed",
    });
  }

  const token = getAdminTokenFromRequest(req);

  if (!verifyAdminToken(token)) {
    return res.status(401).json({
      success: false,
      error: "Unauthorized",
    });
  }

  const supabase = getSupabaseAdmin();

  const { data, error } = await supabase
    .from("impact_donations")
    .select(
      "id, title, organization_name, cause, description, amount, currency, donation_date, is_published, created_at, updated_at"
    )
    .order("donation_date", { ascending: false })
    .order("created_at", { ascending: false })
    .order("id", { ascending: false });

  if (error || !Array.isArray(data)) {
    console.error("Admin impact donations read error:", error);

    return res.status(500).json({
      success: false,
      error: "Failed to load impact donations",
    });
  }

  return res.status(200).json({
    success: true,
    donations: data,
  });
}
    
    // ---------------------------------------------------------
    // STEP 05.4C — Secure Humanity Impact donation CREATE.
    // Admin-only. Same-origin. Strict EUR donation validation.
    // ---------------------------------------------------------
    if (req.query?.action === "create-impact-donation") {
      res.setHeader("Cache-Control", "no-store");

      if (req.method !== "POST") {
        res.setHeader("Allow", "POST");

        return res.status(405).json({
          success: false,
          error: "Method not allowed",
        });
      }

      const token = getAdminTokenFromRequest(req);

      if (!verifyAdminToken(token)) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
        });
      }

      // Same-origin protection.
      const origin = req.headers.origin;
      const host = req.headers.host;

      if (
        typeof origin !== "string" ||
        typeof host !== "string" ||
        !host ||
        origin !== `https://${host}`
      ) {
        return res.status(403).json({
          success: false,
          error: "Invalid origin",
        });
      }

      // Require JSON requests.
      const contentType = String(
        req.headers["content-type"] || ""
      ).split(";")[0].trim().toLowerCase();

      if (contentType !== "application/json") {
        return res.status(415).json({
          success: false,
          error: "Unsupported content type",
        });
      }

      const body = req.body;

      if (
        !body ||
        typeof body !== "object" ||
        Array.isArray(body)
      ) {
        return res.status(400).json({
          success: false,
          error: "Invalid request body",
        });
      }

      // Reject unexpected fields.
      const allowedFields = [
        "title",
        "organizationName",
        "cause",
        "description",
        "amount",
        "currency",
        "donationDate",
        "isPublished",
      ];

      if (
        Object.keys(body).some(
          key => !allowedFields.includes(key)
        )
      ) {
        return res.status(400).json({
          success: false,
          error: "Unexpected request fields",
        });
      }

      // Required text fields.
      const cleanTitle =
        typeof body.title === "string"
          ? body.title.trim()
          : "";

      const cleanOrganizationName =
        typeof body.organizationName === "string"
          ? body.organizationName.trim()
          : "";

      if (!cleanTitle || cleanTitle.length > 200) {
        return res.status(400).json({
          success: false,
          error: "Invalid donation title",
        });
      }

      if (
        !cleanOrganizationName ||
        cleanOrganizationName.length > 200
      ) {
        return res.status(400).json({
          success: false,
          error: "Invalid organization name",
        });
      }

      // Optional text fields must be strings or null.
      if (
        body.cause !== undefined &&
        body.cause !== null &&
        typeof body.cause !== "string"
      ) {
        return res.status(400).json({
          success: false,
          error: "Invalid donation cause",
        });
      }

      if (
        body.description !== undefined &&
        body.description !== null &&
        typeof body.description !== "string"
      ) {
        return res.status(400).json({
          success: false,
          error: "Invalid donation description",
        });
      }

      const cleanCause =
        typeof body.cause === "string"
          ? body.cause.trim() || null
          : null;

      const cleanDescription =
        typeof body.description === "string"
          ? body.description.trim() || null
          : null;

      if (cleanCause && cleanCause.length > 500) {
        return res.status(400).json({
          success: false,
          error: "Donation cause is too long",
        });
      }

      if (
        cleanDescription &&
        cleanDescription.length > 10000
      ) {
        return res.status(400).json({
          success: false,
          error: "Donation description is too long",
        });
      }

      // Strict monetary validation.
      // Compatible with the existing frontend string payload.
      const rawAmount = body.amount;

      const amountText =
        typeof rawAmount === "string"
          ? rawAmount.trim()
          : typeof rawAmount === "number" &&
            Number.isFinite(rawAmount)
            ? String(rawAmount)
            : "";

      if (
        !/^\d{1,10}(?:\.\d{1,2})?$/.test(amountText)
      ) {
        return res.status(400).json({
          success: false,
          error: "Invalid donation amount",
        });
      }

      const [wholePart, decimalPart = ""] =
        amountText.split(".");

      const amountCents =
        Number(wholePart) * 100 +
        Number(decimalPart.padEnd(2, "0"));

      if (
        !Number.isSafeInteger(amountCents) ||
        amountCents < 1 ||
        amountCents > 999999999999
      ) {
        return res.status(400).json({
          success: false,
          error: "Donation amount out of range",
        });
      }

      const canonicalAmount =
        `${Math.floor(amountCents / 100)}.` +
        String(amountCents % 100).padStart(2, "0");

      // Humanity Impact uses EUR exclusively.
      const cleanCurrency =
        typeof body.currency === "string"
          ? body.currency.trim().toUpperCase()
          : "";

      if (cleanCurrency !== "EUR") {
        return res.status(400).json({
          success: false,
          error: "Only EUR donations are supported",
        });
      }

      // Validate calendar date and reject future donations.
      const cleanDonationDate =
        typeof body.donationDate === "string"
          ? body.donationDate.trim()
          : "";

      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(cleanDonationDate) ||
        cleanDonationDate.startsWith("0000-")
      ) {
        return res.status(400).json({
          success: false,
          error: "Invalid donation date format",
        });
      }

      const parsedDate = new Date(
        `${cleanDonationDate}T00:00:00Z`
      );

      if (
        Number.isNaN(parsedDate.getTime()) ||
        parsedDate.toISOString().slice(0, 10) !==
          cleanDonationDate
      ) {
        return res.status(400).json({
          success: false,
          error: "Invalid donation date",
        });
      }

      const todayUTC =
        new Date().toISOString().slice(0, 10);

      if (cleanDonationDate > todayUTC) {
        return res.status(400).json({
          success: false,
          error: "Donation date cannot be in the future",
        });
      }

      // Require an explicit publication decision.
      if (typeof body.isPublished !== "boolean") {
        return res.status(400).json({
          success: false,
          error: "Invalid publication status",
        });
      }

      // Database access only after all validations pass.
      const supabase = getSupabaseAdmin();

      const { data, error } = await supabase
        .from("impact_donations")
        .insert({
          title: cleanTitle,
          organization_name: cleanOrganizationName,
          cause: cleanCause,
          description: cleanDescription,
          amount: canonicalAmount,
          currency: cleanCurrency,
          donation_date: cleanDonationDate,
          is_published: body.isPublished,
        })
        .select(
          "id, title, organization_name, cause, description, amount, currency, donation_date, is_published, created_at, updated_at"
        )
        .single();

      if (error) {
        console.error(
          "Admin impact donation create error:",
          error.code || "Unknown database error"
        );

        return res.status(500).json({
          success: false,
          error: "Failed to create impact donation",
        });
      }

      // Verify the returned record before reporting success.
      const validReturnedRecord =
        data !== null &&
        typeof data === "object" &&
        !Array.isArray(data) &&
        typeof data.id === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          data.id
        ) &&
        data.title === cleanTitle &&
        data.organization_name === cleanOrganizationName &&
        data.cause === cleanCause &&
        data.description === cleanDescription &&
        (
          typeof data.amount === "number" ||
          typeof data.amount === "string"
        ) &&
        Number(data.amount) === Number(canonicalAmount) &&
        data.currency === cleanCurrency &&
        data.donation_date === cleanDonationDate &&
        data.is_published === body.isPublished &&
        typeof data.created_at === "string" &&
        Number.isFinite(Date.parse(data.created_at)) &&
        typeof data.updated_at === "string" &&
        Number.isFinite(Date.parse(data.updated_at)) &&
        Date.parse(data.updated_at) >=
          Date.parse(data.created_at);

      if (!validReturnedRecord) {
        console.error(
          "Unexpected impact donation create result"
        );

        return res.status(500).json({
          success: false,
          error:
            "Creation result could not be verified. Inspect donations before retrying.",
        });
      }

      return res.status(201).json({
        success: true,
        donation: data,
      });
    }

    // ---------------------------------------------------------
    // STEP 05.6C — Secure Humanity Impact donation UPDATE.
    // Admin-only. Same-origin. Strict EUR donation validation.
    // Atomic optimistic concurrency using id and updated_at.
    // ---------------------------------------------------------
    if (req.query?.action === "update-impact-donation") {
      res.setHeader("Cache-Control", "no-store");

      if (req.method !== "POST") {
        res.setHeader("Allow", "POST");

        return res.status(405).json({
          success: false,
          error: "Method not allowed",
        });
      }

      const token = getAdminTokenFromRequest(req);

      if (!verifyAdminToken(token)) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
        });
      }

      // Same-origin protection.
      const origin = req.headers.origin;
      const host = req.headers.host;

      if (
        typeof origin !== "string" ||
        typeof host !== "string" ||
        !host ||
        origin !== `https://${host}`
      ) {
        return res.status(403).json({
          success: false,
          error: "Invalid origin",
        });
      }

      // Require JSON requests.
      const contentType = String(
        req.headers["content-type"] || ""
      ).split(";")[0].trim().toLowerCase();

      if (contentType !== "application/json") {
        return res.status(415).json({
          success: false,
          error: "Unsupported content type",
        });
      }

      const body = req.body;

      if (
        !body ||
        typeof body !== "object" ||
        Array.isArray(body)
      ) {
        return res.status(400).json({
          success: false,
          error: "Invalid request body",
        });
      }

      // Reject unexpected fields.
      const allowedFields = [
        "id",
        "expectedUpdatedAt",
        "title",
        "organizationName",
        "cause",
        "description",
        "amount",
        "currency",
        "donationDate",
        "isPublished",
      ];

      if (
        Object.keys(body).some(
          key => !allowedFields.includes(key)
        )
      ) {
        return res.status(400).json({
          success: false,
          error: "Unexpected request fields",
        });
      }

      // UPDATE is a full replacement: require all fields, including
      // nullable fields, to avoid accidentally clearing stored data.
      if (
        allowedFields.some(
          key => !Object.prototype.hasOwnProperty.call(body, key)
        )
      ) {
        return res.status(400).json({
          success: false,
          error: "Missing required update fields",
        });
      }

      const cleanId =
        typeof body.id === "string"
          ? body.id.trim().toLowerCase()
          : "";

      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(cleanId)
      ) {
        return res.status(400).json({
          success: false,
          error: "Invalid donation ID",
        });
      }

      // Compare UTC timestamp strings at PostgreSQL precision (six
      // fractional digits). Never round the incoming version for the filter.
      function canonicalUtcVersion(value) {
        if (typeof value !== "string") return null;

        const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(?:Z|\+00:00)$/.exec(value);
        if (!match || match[0] !== value || match[1].startsWith("0000-")) return null;

        const normalized =
          match[1] + "." + (match[2] || "").padEnd(6, "0") + "Z";
        const parsed = new Date(normalized);

        if (
          !Number.isFinite(parsed.getTime()) ||
          parsed.toISOString().slice(0, 19) !== match[1]
        ) {
          return null;
        }

        return normalized;
      }

      const expectedUpdatedAt = body.expectedUpdatedAt;
      const expectedVersion = canonicalUtcVersion(expectedUpdatedAt);

      if (!expectedVersion) {
        return res.status(400).json({
          success: false,
          error: "Invalid expected donation version",
        });
      }

      // Required text fields.
      const cleanTitle =
        typeof body.title === "string"
          ? body.title.trim()
          : "";

      const cleanOrganizationName =
        typeof body.organizationName === "string"
          ? body.organizationName.trim()
          : "";

      if (!cleanTitle || cleanTitle.length > 200) {
        return res.status(400).json({
          success: false,
          error: "Invalid donation title",
        });
      }

      if (
        !cleanOrganizationName ||
        cleanOrganizationName.length > 200
      ) {
        return res.status(400).json({
          success: false,
          error: "Invalid organization name",
        });
      }

      // Optional text fields must be strings or null.
      if (
        body.cause !== undefined &&
        body.cause !== null &&
        typeof body.cause !== "string"
      ) {
        return res.status(400).json({
          success: false,
          error: "Invalid donation cause",
        });
      }

      if (
        body.description !== undefined &&
        body.description !== null &&
        typeof body.description !== "string"
      ) {
        return res.status(400).json({
          success: false,
          error: "Invalid donation description",
        });
      }

      const cleanCause =
        typeof body.cause === "string"
          ? body.cause.trim() || null
          : null;

      const cleanDescription =
        typeof body.description === "string"
          ? body.description.trim() || null
          : null;

      if (cleanCause && cleanCause.length > 500) {
        return res.status(400).json({
          success: false,
          error: "Donation cause is too long",
        });
      }

      if (
        cleanDescription &&
        cleanDescription.length > 10000
      ) {
        return res.status(400).json({
          success: false,
          error: "Donation description is too long",
        });
      }

      // Strict monetary validation.
      // Compatible with the existing frontend string payload.
      const rawAmount = body.amount;

      const amountText =
        typeof rawAmount === "string"
          ? rawAmount.trim()
          : typeof rawAmount === "number" &&
            Number.isFinite(rawAmount)
            ? String(rawAmount)
            : "";

      if (
        !/^\d{1,10}(?:\.\d{1,2})?$/.test(amountText)
      ) {
        return res.status(400).json({
          success: false,
          error: "Invalid donation amount",
        });
      }

      const [wholePart, decimalPart = ""] =
        amountText.split(".");

      const amountCents =
        Number(wholePart) * 100 +
        Number(decimalPart.padEnd(2, "0"));

      if (
        !Number.isSafeInteger(amountCents) ||
        amountCents < 1 ||
        amountCents > 999999999999
      ) {
        return res.status(400).json({
          success: false,
          error: "Donation amount out of range",
        });
      }

      const canonicalAmount =
        `${Math.floor(amountCents / 100)}.` +
        String(amountCents % 100).padStart(2, "0");

      // Humanity Impact uses EUR exclusively.
      const cleanCurrency =
        typeof body.currency === "string"
          ? body.currency.trim().toUpperCase()
          : "";

      if (cleanCurrency !== "EUR") {
        return res.status(400).json({
          success: false,
          error: "Only EUR donations are supported",
        });
      }

      // Validate calendar date and reject future donations.
      const cleanDonationDate =
        typeof body.donationDate === "string"
          ? body.donationDate.trim()
          : "";

      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(cleanDonationDate) ||
        cleanDonationDate.startsWith("0000-")
      ) {
        return res.status(400).json({
          success: false,
          error: "Invalid donation date format",
        });
      }

      const parsedDate = new Date(
        `${cleanDonationDate}T00:00:00Z`
      );

      if (
        Number.isNaN(parsedDate.getTime()) ||
        parsedDate.toISOString().slice(0, 10) !==
          cleanDonationDate
      ) {
        return res.status(400).json({
          success: false,
          error: "Invalid donation date",
        });
      }

      const todayUTC =
        new Date().toISOString().slice(0, 10);

      if (cleanDonationDate > todayUTC) {
        return res.status(400).json({
          success: false,
          error: "Donation date cannot be in the future",
        });
      }

      // Require an explicit publication decision.
      if (typeof body.isPublished !== "boolean") {
        return res.status(400).json({
          success: false,
          error: "Invalid publication status",
        });
      }

      // Database access only after all validations pass.
      // Advance the version even for two requests within one millisecond.
      // Keep the original microseconds in the conditional UPDATE filter.
      const nextVersionDate = new Date(
        Math.max(Date.now(), Date.parse(expectedVersion) + 1)
      );
      if (
        !Number.isFinite(nextVersionDate.getTime()) ||
        nextVersionDate.getUTCFullYear() > 9999
      ) {
        return res.status(400).json({
          success: false,
          error: "Invalid expected donation version",
        });
      }
      const nextUpdatedAt = nextVersionDate.toISOString();

      try {
        const supabase = getSupabaseAdmin();

        const { data, error } = await supabase
          .from("impact_donations")
          .update({
            title: cleanTitle,
            organization_name: cleanOrganizationName,
            cause: cleanCause,
            description: cleanDescription,
            amount: canonicalAmount,
            currency: cleanCurrency,
            donation_date: cleanDonationDate,
            is_published: body.isPublished,
            updated_at: nextUpdatedAt,
          })
          .eq("id", cleanId)
          .eq("updated_at", expectedUpdatedAt)
          .select(
            "id, title, organization_name, cause, description, amount, currency, donation_date, is_published, created_at, updated_at"
          )
          .maybeSingle();

        if (error) {
          console.error(
            "Admin impact donation update error:",
            error.code || "Unknown database error"
          );

          return res.status(500).json({
            success: false,
            error: "Failed to update impact donation",
          });
        }

        // No row matched: distinguish a stale version from a missing row.
        // This read is diagnostic only and must never trigger another UPDATE.
        if (data === null) {
          const { data: existing, error: lookupError } = await supabase
            .from("impact_donations")
            .select("id")
            .eq("id", cleanId)
            .maybeSingle();

          if (
            lookupError ||
            (existing !== null && existing?.id !== cleanId)
          ) {
            console.error("Impact donation update conflict lookup failed");

            return res.status(500).json({
              success: false,
              error: "Could not verify donation state",
            });
          }

          if (existing === null) {
            return res.status(404).json({
              success: false,
              error: "Impact donation not found",
            });
          }

          return res.status(409).json({
            success: false,
            error: "Donation was changed by another operation. Reload and review before retrying.",
          });
        }

        // Verify the returned record before reporting success.
        const validReturnedRecord =
          data !== null &&
          typeof data === "object" &&
          !Array.isArray(data) &&
          data.id === cleanId &&
          data.title === cleanTitle &&
          data.organization_name === cleanOrganizationName &&
          data.cause === cleanCause &&
          data.description === cleanDescription &&
          (
            typeof data.amount === "number" ||
            typeof data.amount === "string"
          ) &&
          Number(data.amount) === Number(canonicalAmount) &&
          data.currency === cleanCurrency &&
          data.donation_date === cleanDonationDate &&
          data.is_published === body.isPublished &&
          canonicalUtcVersion(data.created_at) !== null &&
          canonicalUtcVersion(data.updated_at) ===
            canonicalUtcVersion(nextUpdatedAt) &&
          canonicalUtcVersion(data.updated_at) > expectedVersion &&
          canonicalUtcVersion(data.updated_at) >=
            canonicalUtcVersion(data.created_at);

        if (!validReturnedRecord) {
          console.error(
            "Unexpected impact donation update result"
          );

          return res.status(500).json({
            success: false,
            error:
              "Update result could not be verified. Inspect donations before retrying.",
          });
        }

        return res.status(200).json({
          success: true,
          donation: data,
        });
      } catch {
        console.error("Impact donation update operation failed");

        return res.status(500).json({
          success: false,
          error: "Failed to verify update. Inspect donations before retrying.",
        });
      }
    }

    // ---------------------------------------------------------
    // STEP 05.7B — Secure Humanity Impact donation DELETE.
    // Admin-only. Same-origin. Atomic optimistic concurrency.
    // ---------------------------------------------------------
    if (req.query?.action === "delete-impact-donation") {
      res.setHeader("Cache-Control", "no-store");

      if (req.method !== "POST") {
        res.setHeader("Allow", "POST");
        return res.status(405).json({
          success: false,
          error: "Method not allowed",
        });
      }

      const token = getAdminTokenFromRequest(req);
      if (!verifyAdminToken(token)) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
        });
      }

      const origin = req.headers.origin;
      const host = req.headers.host;
      if (
        typeof origin !== "string" ||
        typeof host !== "string" ||
        !host ||
        origin !== `https://${host}`
      ) {
        return res.status(403).json({
          success: false,
          error: "Invalid origin",
        });
      }

      const contentType = String(
        req.headers["content-type"] || ""
      ).split(";")[0].trim().toLowerCase();
      if (contentType !== "application/json") {
        return res.status(415).json({
          success: false,
          error: "Unsupported content type",
        });
      }

      const body = req.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return res.status(400).json({
          success: false,
          error: "Invalid request body",
        });
      }

      const allowedFields = ["id", "expectedUpdatedAt"];
      if (Object.keys(body).some(key => !allowedFields.includes(key))) {
        return res.status(400).json({
          success: false,
          error: "Unexpected request fields",
        });
      }

      if (allowedFields.some(
        key => !Object.prototype.hasOwnProperty.call(body, key)
      )) {
        return res.status(400).json({
          success: false,
          error: "Missing required delete fields",
        });
      }

      const cleanId =
        typeof body.id === "string" ? body.id.trim().toLowerCase() : "";
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(cleanId)
      ) {
        return res.status(400).json({
          success: false,
          error: "Invalid donation ID",
        });
      }

      // Same UTC/microsecond contract as the hardened UPDATE endpoint.
      function canonicalUtcVersion(value) {
        if (typeof value !== "string") return null;
        const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(?:Z|\+00:00)$/.exec(value);
        if (!match || match[0] !== value || match[1].startsWith("0000-")) {
          return null;
        }

        const normalized =
          match[1] + "." + (match[2] || "").padEnd(6, "0") + "Z";
        const parsed = new Date(normalized);
        return Number.isFinite(parsed.getTime()) &&
          parsed.toISOString().slice(0, 19) === match[1]
          ? normalized
          : null;
      }

      const expectedUpdatedAt = body.expectedUpdatedAt;
      const expectedVersion = canonicalUtcVersion(expectedUpdatedAt);
      if (!expectedVersion) {
        return res.status(400).json({
          success: false,
          error: "Invalid expected donation version",
        });
      }

      try {
        const supabase = getSupabaseAdmin();

        // Both conditions must match in the same DELETE statement.
        // Never retry using only the ID. Preserve the raw UTC precision.
        const { data, error } = await supabase
          .from("impact_donations")
          .delete()
          .eq("id", cleanId)
          .eq("updated_at", expectedUpdatedAt)
          .select("id, title, updated_at")
          .maybeSingle();

        if (error) {
          console.error("Admin impact donation delete error");
          return res.status(500).json({
            success: false,
            error: "Failed to verify deletion. Inspect donations before retrying.",
          });
        }

        if (data === null) {
          // Diagnostic read only: distinguish missing from stale.
          const { data: existing, error: lookupError } = await supabase
            .from("impact_donations")
            .select("id")
            .eq("id", cleanId)
            .maybeSingle();

          if (lookupError || (existing !== null && existing?.id !== cleanId)) {
            console.error("Impact donation delete conflict lookup failed");
            return res.status(500).json({
              success: false,
              error: "Could not verify donation state. Inspect donations before retrying.",
            });
          }

          if (existing === null) {
            return res.status(404).json({
              success: false,
              error: "Impact donation not found",
            });
          }

          return res.status(409).json({
            success: false,
            error: "Donation was changed by another operation. Reload and review before retrying.",
          });
        }

        if (
          !data ||
          typeof data !== "object" ||
          Array.isArray(data) ||
          data.id !== cleanId ||
          typeof data.title !== "string" ||
          canonicalUtcVersion(data.updated_at) !== expectedVersion
        ) {
          console.error("Unexpected impact donation delete result");
          return res.status(500).json({
            success: false,
            error: "Deletion result could not be verified. Inspect donations before retrying.",
          });
        }

        return res.status(200).json({
          success: true,
          deletedDonation: {
            id: data.id,
            title: data.title,
            updated_at: data.updated_at,
          },
        });
      } catch {
        console.error("Impact donation delete operation failed");
        return res.status(500).json({
          success: false,
          error: "Failed to verify deletion. Inspect donations before retrying.",
        });
      }
    }

        // ---------------------------------------------------------
    // GET ?action=submissions
    // Secure Admin submissions read.
    // Read-only: no database modifications.
    // ---------------------------------------------------------
    
    // ---------------------------------------------------------
    // GET ?action=submissions
    // Secure Admin submissions read with filters.
    // Read-only: no database modifications.
    // ---------------------------------------------------------
    if (
      req.method === "GET" &&
      req.query?.action === "submissions"
    ) {
      res.setHeader("Cache-Control", "private, no-store");
      if (!validCertificateAdminSession(req)) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
        });
      }

      const status = req.query?.status || "pending";
      const room = req.query?.room || "ALL";

      if (!["pending", "approved", "rejected"].includes(status)) {
        return res.status(400).json({
          success: false,
          error: "Invalid submission status",
        });
      }

      if (!["ALL", "Identity", "Love", "Creativity"].includes(room)) {
        return res.status(400).json({
          success: false,
          error: "Invalid room",
        });
      }

      const supabase = getSupabaseAdmin();

      let query = supabase
        .from("submissions")
        .select(
          "submission_id, full_name, room, slot_code, image_file_name, approval_status, created_at, note, moderation_status, moderation_reason, note_flagged, image_moderation_status, image_moderation_reason, image_flagged, review_version, review_rejection_reason, approved_at"
        )
        .eq("approval_status", status)
        .order("created_at", { ascending: false })
        .limit(1000);

      if (room !== "ALL") {
        query = query.eq("room", room);
      }

      const { data, error } = await query;

      if (error) {
        console.error("Admin submissions query error:", error);

        return res.status(500).json({
          success: false,
          error: "Failed to load submissions",
        });
      }

      return res.status(200).json({
        success: true,
        mode: "read-only",
        status,
        room,
        total: data?.length || 0,
        submissions: data || [],
      });
    }

    // ---------------------------------------------------------
    // GET ?action=comments
    
    // ---------------------------------------------------------
    // GET ?action=comments
    // Load comments for the authenticated admin.
    // ---------------------------------------------------------

    // ---------------------------------------------------------
// GET ?action=submission-stats
// Secure Admin submission statistics.
// Read-only: no database modifications.
// ---------------------------------------------------------
if (
  req.method === "GET" &&
  req.query?.action === "submission-stats"
) {
  res.setHeader("Cache-Control", "no-store");

  const token = getAdminTokenFromRequest(req);

  if (!verifyAdminToken(token)) {
    return res.status(401).json({
      success: false,
      error: "Unauthorized",
    });
  }

  const supabase = getSupabaseAdmin();

  const [pendingResult, approvedResult, rejectedResult] =
    await Promise.all([
      supabase
        .from("submissions")
        .select("*", { count: "exact", head: true })
        .eq("approval_status", "pending"),

      supabase
        .from("submissions")
        .select("*", { count: "exact", head: true })
        .eq("approval_status", "approved"),

      supabase
        .from("submissions")
        .select("*", { count: "exact", head: true })
        .eq("approval_status", "rejected"),
    ]);

  if (
    pendingResult.error ||
    approvedResult.error ||
    rejectedResult.error ||
    !Number.isSafeInteger(pendingResult.count) ||
    !Number.isSafeInteger(approvedResult.count) ||
    !Number.isSafeInteger(rejectedResult.count)
  ) {
    console.error("Admin submission statistics query failed");

    return res.status(500).json({
      success: false,
      error: "Failed to load submission statistics",
    });
  }

  return res.status(200).json({
    success: true,
    pending: pendingResult.count,
    approved: approvedResult.count,
    rejected: rejectedResult.count,
  });
}

// ---------------------------------------------------------

    
    // ---------------------------------------------------------
    // GET ?action=approval-inspect&submissionId=...
    // Secure read-only inspection of one submission and slot.
    // ---------------------------------------------------------
    if (
      req.method === "GET" &&
      req.query?.action === "approval-inspect"
    ) {
      const token = getAdminTokenFromRequest(req);

      if (!verifyAdminToken(token)) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
        });
      }

      const submissionId = req.query?.submissionId;

      if (
        typeof submissionId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(submissionId)
      ) {
        return res.status(400).json({
          success: false,
          error: "Invalid submission ID",
        });
      }

      const supabase = getSupabaseAdmin();

      const { data: submission, error: submissionError } =
        await supabase
          .from("submissions")
          .select(
            "submission_id, slot_code, room, wall, section, spot, approval_status, section_number, view_number"
          )
          .eq("submission_id", submissionId)
          .maybeSingle();

      if (submissionError) {
        console.error("Approval inspection error:", submissionError);

        return res.status(500).json({
          success: false,
          error: "Failed to inspect submission",
        });
      }

      if (!submission) {
        return res.status(404).json({
          success: false,
          error: "Submission not found",
        });
      }

      if (!submission.slot_code) {
        return res.status(409).json({
          success: false,
          error: "Submission has no linked slot",
        });
      }

      const { data: slot, error: slotError } =
        await supabase
          .from("slots")
          .select(
            "slot_code, room, wall, section, row_number, col_number, status, submission_id, payment_confirmed, section_number, view_number"
          )
          .eq("slot_code", submission.slot_code)
          .maybeSingle();

      if (slotError) {
        console.error("Approval slot inspection error:", slotError);

        return res.status(500).json({
          success: false,
          error: "Failed to inspect slot",
        });
      }

      if (!slot) {
        return res.status(409).json({
          success: false,
          error: "Linked slot not found",
        });
      }

      const slotLinkedCorrectly =
        slot.submission_id === submission.submission_id;

      const positionMatches =
        slot.room === submission.room &&
        slot.wall === submission.wall &&
        slot.section === submission.section &&
        submission.spot ===
          `R${slot.row_number}-C${slot.col_number}`;

      const galleryV2Position =
        /^(F([1-9]|10)|L[1-6]|R[1-6])$/.test(
          slot.section || ""
        ) &&
        /^(F([1-9]|10)|L[1-6]|R[1-6])$/.test(
          submission.section || ""
        );

      return res.status(200).json({
        success: true,
        mode: "read-only",
        submission,
        slot,
        checks: {
          slotLinkedCorrectly,
          positionMatches,
          galleryV2Position,
          readyForApproval:
            submission.approval_status === "pending" &&
            slot.status === "submitted" &&
            slotLinkedCorrectly &&
            positionMatches,
        },
      });
    }

    // ---------------------------------------------------------
// POST ?action=approval-prepare
// Verify Admin session before future approval operations.
// No database changes and no emails.
// ---------------------------------------------------------
if (
  req.method === "POST" &&
  req.query?.action === "approval-prepare"
) {
  const token = getAdminTokenFromRequest(req);

  if (!verifyAdminToken(token)) {
    return res.status(401).json({
      success: false,
      error: "Unauthorized",
    });
  }

  
const { submissionId } = req.body || {};

if (
  typeof submissionId !== "string" ||
  !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(submissionId)
) {
  return res.status(400).json({
    success: false,
    error: "Invalid submission ID",
  });
}

const supabase = getSupabaseAdmin();

const { data: submission, error: submissionError } =
  await supabase
    .from("submissions")
    .select("submission_id, slot_code, room, wall, section, spot, approval_status")
    .eq("submission_id", submissionId)
    .maybeSingle();

if (submissionError) {
  console.error("Approval preparation submission error:", submissionError);
  return res.status(500).json({
    success: false,
    error: "Failed to inspect submission",
  });
}

if (!submission) {
  return res.status(404).json({
    success: false,
    error: "Submission not found",
  });
}

if (!submission.slot_code) {
  return res.status(409).json({
    success: false,
    error: "Submission has no linked slot",
  });
}

const { data: slot, error: slotError } =
  await supabase
    .from("slots")
    .select("slot_code, room, wall, section, row_number, col_number, status, submission_id, payment_confirmed, section_number, view_number")
    .eq("slot_code", submission.slot_code)
    .maybeSingle();

if (slotError) {
  console.error("Approval preparation slot error:", slotError);
  return res.status(500).json({
    success: false,
    error: "Failed to inspect slot",
  });
}

if (!slot) {
  return res.status(409).json({
    success: false,
    error: "Linked slot not found",
  });
}

const checks = {
  pending: submission.approval_status === "pending",
  slotSubmitted: slot.status === "submitted",
  slotLinkedCorrectly:
    slot.submission_id === submission.submission_id,
  roomMatches: slot.room === submission.room,
  wallMatches: slot.wall === submission.wall,
  sectionMatches: slot.section === submission.section,
  paymentFlagConfirmed: slot.payment_confirmed === true,
};

const readyForFurtherReview =
  checks.pending &&
  checks.slotSubmitted &&
  checks.slotLinkedCorrectly &&
  checks.roomMatches &&
  checks.wallMatches &&
  checks.sectionMatches;

return res.status(200).json({
  success: true,
  mode: "read-only",
  submissionId: submission.submission_id,
  slotCode: slot.slot_code,
  checks,
  readyForFurtherReview,
  message: "Submission inspected; approval not executed",
});

}
    
    // ---------------------------------------------------------
    // GET ?action=approval-check
    // Secure read-only approval test.
    // ---------------------------------------------------------
    if (
      req.method === "GET" &&
      req.query?.action === "approval-check"
    ) {
      const token = getAdminTokenFromRequest(req);

      if (!verifyAdminToken(token)) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
        });
      }

      return res.status(200).json({
        success: true,
        mode: "read-only",
        message: "Secure approval endpoint ready",
      });
    }

    if (req.method === "GET") {
      if (req.query?.action !== "comments") {
        return res.status(400).json({
          error: "Invalid action",
        });
      }

      const token = getAdminTokenFromRequest(req);

      if (!verifyAdminToken(token)) {
        return res.status(401).json({
          error: "Unauthorized",
        });
      }

      const supabase = getSupabaseAdmin();

      const { data, error } = await supabase
        .from("photo_comments")
        .select(
          "id, submission_id, user_id, comment, created_at, approval_status, moderation_flagged, moderation_categories, moderation_model, moderated_at, approved_at"
        )
        .order("created_at", { ascending: false })
        .limit(200);

      if (error) {
        console.error("Admin comments query error:", error);

        return res.status(500).json({
          error: "Failed to load comments",
        });
      }

      return res.status(200).json({
        success: true,
        comments: data || [],
      });
    }
    
    // ---------------------------------------------------------
    // GET ?action=approval-check
    // STEP 7.75 — Read-only approval verification.
    // No database updates and no emails.
    // ---------------------------------------------------------
    if (
      req.method === "GET" &&
      req.query?.action === "approval-check"
    ) {
      const token = getAdminTokenFromRequest(req);

      if (!verifyAdminToken(token)) {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
        });
      }

      return res.status(200).json({
        success: true,
        mode: "read-only",
        message: "Secure approval endpoint ready",
      });
    }

    // ---------------------------------------------------------
    // POST ?action=moderate-comment
    // Approve or reject a photo comment.
    // ---------------------------------------------------------
    if (
      req.method === "POST" &&
      req.query?.action === "moderate-comment"
    ) {
      const token = getAdminTokenFromRequest(req);

      if (!verifyAdminToken(token)) {
        return res.status(401).json({
          error: "Unauthorized",
        });
      }

      const { commentId, decision } = req.body || {};

      if (!commentId) {
        return res.status(400).json({
          error: "Missing commentId",
        });
      }

      if (decision !== "approve" && decision !== "reject") {
        return res.status(400).json({
          error: "Invalid decision",
        });
      }

      const supabase = getSupabaseAdmin();

      const updateData =
        decision === "approve"
          ? {
              approval_status: "approved",
              approved_at: new Date().toISOString(),
            }
          : {
              approval_status: "rejected",
              approved_at: null,
            };

      const { data, error } = await supabase
        .from("photo_comments")
        .update(updateData)
        .eq("id", commentId)
        .select(
          "id, submission_id, comment, approval_status, moderation_flagged, approved_at"
        )
        .maybeSingle();

      if (error) {
        console.error("Admin comment moderation error:", error);

        return res.status(500).json({
          error: "Failed to moderate comment",
        });
      }

      if (!data) {
        return res.status(404).json({
          error: "Comment not found",
        });
      }

      return res.status(200).json({
        success: true,
        comment: data,
      });
    }

    // ---------------------------------------------------------
    // POST
    // Existing admin login.
    // ---------------------------------------------------------
    if (req.method === "POST") {
      const { password } = req.body || {};

      if (!password) {
        return res.status(400).json({
          error: "Missing password",
        });
      }

      if (
        !process.env.ADMIN_PANEL_PASSWORD ||
        password !== process.env.ADMIN_PANEL_PASSWORD
      ) {
        return res.status(401).json({
          error: "Invalid password",
        });
      }

      const token = createAdminToken();

      res.setHeader(
        "Set-Cookie",
        [
          `thm_admin_session=${token}`,
          "Path=/",
          "HttpOnly",
          "Secure",
          "SameSite=Strict",
          "Max-Age=28800",
        ].join("; ")
      );

      return res.status(200).json({
        success: true,
      });
    }

    return res.status(405).json({
      error: "Method not allowed",
    });
  } catch (error) {
    console.error("Admin API error:", error);

    return res.status(500).json({
      error: "Server error",
    });
  }
}
