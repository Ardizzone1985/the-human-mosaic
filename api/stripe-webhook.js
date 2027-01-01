import Stripe from "stripe";
import { createClient } from "@supabase/supabase-js";
import crypto from "crypto";
import { Resend } from "resend";

export const config = {
  api: {
    bodyParser: false,
  },
};

async function getRawBody(req) {
  return await new Promise((resolve, reject) => {
    const chunks = [];

    req.on("data", (chunk) =>
      chunks.push(Buffer.from(chunk))
    );

    req.on("end", () =>
      resolve(Buffer.concat(chunks))
    );

    req.on("error", reject);
  });
}

// Only signed, paid, registered photographic Checkout sessions can confirm
// a slot. The atomic RPC independently validates the persisted contract.
async function recordRegisteredPhotoPayment(supabase, stripe, event, stripeSecretKey) {
  const snapshot = event.data.object;
  const stripeMode = /^(?:sk|rk)_(live|test)_/.exec(stripeSecretKey)?.[1];
  const expectedLiveMode = stripeMode === "live";
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  function validSession(s) {
    const m = s?.metadata;
    return (
      !!stripeMode &&
      s?.object === "checkout.session" &&
      typeof s.id === "string" &&
      /^cs_(live|test)_[A-Za-z0-9]+$/.test(s.id) &&
      s.id.startsWith(`cs_${stripeMode}_`) &&
      s.livemode === expectedLiveMode &&
      event.livemode === expectedLiveMode &&
      s.mode === "payment" &&
      s.status === "complete" &&
      s.payment_status === "paid" &&
      Number.isSafeInteger(s.amount_total) &&
      s.amount_total >= 0 &&
      s.amount_total <= 2147483647 &&
      typeof s.currency === "string" &&
      /^[a-z]{3}$/.test(s.currency) &&
      Number.isSafeInteger(s.expires_at) &&
      s.expires_at > 0 &&
      m?.source === "immersive_app" &&
      typeof m.checkoutId === "string" && uuid.test(m.checkoutId) &&
      typeof m.reservationId === "string" && uuid.test(m.reservationId) &&
      typeof m.userId === "string" && uuid.test(m.userId) &&
      typeof m.slotCode === "string" &&
      !!m.slotCode.trim() && m.slotCode.length <= 100 &&
      m.slotCode === s.client_reference_id &&
      ["gallery", "wizard"].includes(m.checkoutFlow)
    );
  }

  if (!validSession(snapshot)) {
    // Includes legacy checkouts lacking registry metadata. Do not silently
    // invoke the old, less restrictive photo payment recording RPC.
    console.warn("Paid photo checkout requires reconciliation", {
      eventId: event.id,
      sessionId: snapshot?.id,
    });
    throw new Error("Paid photo checkout has invalid or legacy registry identity");
  }

  // Retrieve the authoritative current Stripe session after signature
  // verification. No payment confirmation based on browser data.
  const verified = await stripe.checkout.sessions.retrieve(snapshot.id);
  if (!validSession(verified) ||
      verified.id !== snapshot.id ||
      verified.amount_total !== snapshot.amount_total ||
      verified.currency !== snapshot.currency ||
      verified.expires_at !== snapshot.expires_at ||
      verified.client_reference_id !== snapshot.client_reference_id ||
      ["source", "checkoutId", "reservationId", "userId", "slotCode", "checkoutFlow"]
        .some((key) => verified.metadata[key] !== snapshot.metadata[key])) {
    console.warn("Paid photo checkout differs from signed event", {
      sessionId: snapshot.id,
    });
    throw new Error("Paid photo checkout verification failed");
  }

  const metadata = verified.metadata;
  const { data: result, error } = await supabase.rpc(
    "record_registered_app_slot_payment",
    {
      p_checkout_id: metadata.checkoutId,
      p_stripe_session_id: verified.id,
      p_reservation_id: metadata.reservationId,
      p_slot_code: metadata.slotCode,
      p_user_id: metadata.userId,
      p_payment_status: verified.payment_status,
      p_amount_total: verified.amount_total,
      p_currency: verified.currency,
      p_expires_at: verified.expires_at,
      p_livemode: verified.livemode,
    }
  );

  if (error) {
    console.error("Registered photo payment database operation failed", {
      sessionId: verified.id,
    });
    throw new Error("Atomic registered photo payment failed");
  }

  if (result === "confirmed" || result === "already_processed") {
    console.log("Registered photo payment processed", {
      sessionId: verified.id,
      result,
    });
  } else if (result === "needs_review") {
    // A genuine paid event was durably recorded (or already retained)
    // for reconciliation. Never automatically grant the disputed slot.
    console.warn("Registered photo payment retained for review", {
      sessionId: verified.id,
      reservationId: metadata.reservationId,
      slotCode: metadata.slotCode,
    });
  } else {
    throw new Error("Unexpected registered photo payment result");
  }
  return result;
}

function slugifyCompany(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// Escape untrusted sponsor-provided text before interpolating into email HTML.
function escapeEmailHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function sendSponsorActivationEmail({
  email,
  contactName,
  company,
  planName,
  placement,
  startsAt,
  endsAt,
  portalToken,
}) {
  if (!email || !portalToken) {
    throw new Error("Missing sponsor email or portal token");
  }

  const resendApiKey =
    process.env.RESEND_API_KEY;

  if (!resendApiKey) {
    throw new Error("Missing RESEND_API_KEY — sponsor activation email not sent");
  }

  const resend =
    new Resend(resendApiKey);

  const portalUrl =
    `https://thehumanmosaic.art/sponsor-portal.html?token=${encodeURIComponent(
      portalToken
    )}`;

  const formatDate = (value) =>
    new Intl.DateTimeFormat("en-GB", {
      day: "2-digit",
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    }).format(new Date(value));

  const safeContactName = escapeEmailHtml(contactName || company || "Partner");
  const safeCompany = escapeEmailHtml(company || "—");
  const safePlanName = escapeEmailHtml(planName || "The Human Mosaic Partner");
  const safePlacement = escapeEmailHtml(placement || "—");

  const { data: emailData, error: emailError } =
  await resend.emails.send({
    from:
      "The Human Mosaic <info@mail.thehumanmosaic.art>",

    to: [email],

    subject:
      "Your partnership is now live — The Human Mosaic",

    html: `
      <div style="font-family:Arial,Helvetica,sans-serif;line-height:1.6;color:#1f1f1f;max-width:680px;margin:0 auto;padding:24px;">
        <div style="background:#ffffff;border:1px solid #e8e8e8;border-radius:20px;padding:32px;">

          <p style="font-size:12px;letter-spacing:0.14em;color:#777;margin:0 0 18px;">
            ONE HUMANITY. MILLIONS OF FACES. ONE MOSAIC.
          </p>

          <h2 style="margin:0 0 18px;font-size:28px;line-height:1.2;">
            Your partnership is now live
          </h2>

          <p>
            Hello ${safeContactName},
          </p>

          <p style="color:#555;">
            Thank you for supporting
            <strong>The Human Mosaic</strong>.
            Your partnership campaign is now active.
          </p>

          <hr style="border:none;border-top:1px solid #e3e3e3;margin:24px 0;">

          <p>
            <strong>Organization:</strong>
            ${safeCompany}
          </p>

          <p>
            <strong>Partnership:</strong>
            ${safePlanName}
          </p>

          <p>
            <strong>Placement:</strong>
            ${safePlacement}
          </p>

          <p>
            <strong>Campaign period:</strong>
            ${formatDate(startsAt)} – ${formatDate(endsAt)}
          </p>

          <hr style="border:none;border-top:1px solid #e3e3e3;margin:24px 0;">

          <h3 style="margin-bottom:8px;">
            Private Performance Dashboard
          </h3>

          <p style="color:#555;">
            Follow your campaign performance, including
            views, website clicks and click-through rate.
          </p>

          <p style="margin:24px 0;">
            <a
              href="${portalUrl}"
              style="display:inline-block;padding:14px 22px;background:#111;color:#fff;border-radius:10px;text-decoration:none;font-weight:700;"
            >
              OPEN PRIVATE DASHBOARD
            </a>
          </p>

          <p style="font-size:14px;color:#666;">
            This dashboard link is private. Please keep it
            secure and do not share it publicly.
          </p>

          <p style="margin-top:24px;">
            For questions or support:
            <a
              href="mailto:info@thehumanmosaic.art"
              style="color:#111;text-decoration:none;font-weight:700;"
            >
              info@thehumanmosaic.art
            </a>
          </p>

          <p style="margin-top:24px;font-weight:700;">
            — The Human Mosaic
          </p>

        </div>
      </div>
    `,

    text: `
Your partnership is now live

Hello ${contactName || company || "Partner"},

Thank you for supporting The Human Mosaic.
Your partnership campaign is now active.

Organization: ${company || "—"}
Partnership: ${planName || "The Human Mosaic Partner"}
Placement: ${placement || "—"}
Campaign period: ${formatDate(startsAt)} – ${formatDate(endsAt)}

Private Performance Dashboard:
${portalUrl}

Follow your campaign performance, including views, website clicks and click-through rate.

This dashboard link is private. Please keep it secure and do not share it publicly.

Support: info@thehumanmosaic.art

— The Human Mosaic
    `.trim(),
    });

  if (emailError || !emailData?.id) {
    throw new Error(
      `Sponsor activation email failed: ${
        emailError?.message || "No email ID returned by Resend"
      }`
    );
  }
  return emailData.id;
}

// Durable, one-per-request activation email record. The unique database
// constraint (sponsor_request_id, email_type) makes concurrent inserts safe.
// Only a pending record can be claimed. Failed/sending records require
// deliberate reconciliation; never blindly resend after an ambiguous outcome.
async function processSponsorActivationEmail(supabase, sponsorRequest, campaign) {
  if (!campaign || campaign.status !== "active") return;
  if (!campaign.starts_at || !campaign.ends_at ||
      new Date(campaign.starts_at).getTime() > Date.now() ||
      new Date(campaign.ends_at).getTime() <= Date.now()) return;

  const { error: enqueueError } = await supabase
    .from("sponsor_email_outbox")
    .upsert({
      sponsor_request_id: sponsorRequest.id,
      email_type: "activation",
      recipient_email: sponsorRequest.email,
      status: "pending",
    }, { onConflict: "sponsor_request_id,email_type", ignoreDuplicates: true });

  if (enqueueError) {
    console.error("Sponsor activation email enqueue failed:", enqueueError);
    return;
  }

  const { data: outboxRow, error: lookupError } = await supabase
    .from("sponsor_email_outbox")
    .select("id, status")
    .eq("sponsor_request_id", sponsorRequest.id)
    .eq("email_type", "activation")
    .single();
  if (lookupError || !outboxRow) {
    console.error("Sponsor activation email outbox lookup failed:", lookupError);
    return;
  }
  if (outboxRow.status !== "pending") return;

  const { data: claimed, error: claimError } = await supabase.rpc(
    "claim_sponsor_activation_email", { p_outbox_id: outboxRow.id }
  );
  if (claimError) {
    console.error("Sponsor activation email claim failed:", claimError);
    return;
  }
  if (!Array.isArray(claimed) || claimed.length !== 1) return;

  // Resend/network errors may be ambiguous: the provider might have
  // accepted the email even when this process did not receive its response.
  // Leave the row in `sending` for MANUAL reconciliation in that case.
  let emailId;
  try {
    emailId = await sendSponsorActivationEmail({
      email: sponsorRequest.email,
      contactName: sponsorRequest.contact_name,
      company: sponsorRequest.company || "Museum Partner",
      planName: sponsorRequest.sponsor_plans?.name ||
        `${sponsorRequest.company || "Museum Partner"} Partner`,
      placement: campaign.placement,
      startsAt: campaign.starts_at,
      endsAt: campaign.ends_at,
      portalToken: campaign.portal_token,
    });
  } catch (error) {
    console.error(
      "Sponsor activation email outcome uncertain; manual Resend reconciliation required:",
      { outboxId: outboxRow.id, message: String(error?.message || error) }
    );
    return;
  }

  const { data: completed, error: completeError } = await supabase.rpc(
    "complete_sponsor_activation_email", {
      p_outbox_id: outboxRow.id,
      p_success: true,
      p_resend_email_id: emailId,
      p_error: null,
    }
  );
  if (completeError || !Array.isArray(completed) || completed.length !== 1) {
    console.error(
      "Sponsor activation email accepted by Resend but completion unconfirmed; manual reconciliation required:",
      { outboxId: outboxRow.id, resendEmailId: emailId, error: completeError }
    );
  }
}

async function activateSponsorCampaign(
  supabase,
  stripe,
  payload
) {

  const {
    requestId,
    placement:
      metadataPlacement = null,
    durationDays:
      metadataDurationDays = null,
    stripeSessionId = null,
  } = payload;
  
if (!stripeSessionId) {
  throw new Error(
    "Missing Stripe session ID for sponsor activation"
  );
}

const verifiedSession =
  await stripe.checkout.sessions.retrieve(
    stripeSessionId
  );
  
const stripePaymentIntentId =
  typeof verifiedSession.payment_intent === "string"
    ? verifiedSession.payment_intent
    : verifiedSession.payment_intent?.id || null;
  
const verifiedPaymentIntent = stripePaymentIntentId
  ? await stripe.paymentIntents.retrieve(
      stripePaymentIntentId
    )
  : null;
  
if (
  verifiedPaymentIntent &&
  verifiedPaymentIntent.status !== "succeeded"
) {
  throw new Error(
    `Sponsor PaymentIntent not succeeded for ${requestId}`
  );
}

if (
  verifiedSession.payment_status !== "paid"
) {
  throw new Error(
    `Sponsor payment not confirmed for session ${stripeSessionId}`
  );
}

if (
  verifiedSession.metadata?.source !== "sponsor" ||
  (
    verifiedSession.metadata?.requestId !== requestId &&
    verifiedSession.client_reference_id !== requestId
  )
) {
  throw new Error(
    `Sponsor session identity mismatch for request ${requestId}`
  );
}
  
if (
  verifiedSession.amount_total == null ||
  !verifiedSession.currency
) {
  throw new Error(
    `Missing Stripe payment amount or currency for ${requestId}`
  );
}

  if (!requestId) {
    console.error(
      "❌ Missing sponsor requestId"
    );
    throw new Error(
  "Missing sponsor requestId in Stripe webhook"
);
  }

  const {
    data: sponsorRequest,
    error: requestError,
  } = await supabase
    .from("sponsor_requests")
    .select(`
      *,
      sponsor_plans (
        id,
        name,
        room,
        placement,
        duration_days
      )
    `)
    .eq("id", requestId)
    .single();

  if (
    requestError ||
    !sponsorRequest
  ) {
    console.error(
      "❌ Sponsor request not found:",
      requestError
    );
    throw new Error(
  `Sponsor request lookup failed for ${requestId}`
);
  }
  
const expectedAmount =
  Number(sponsorRequest.quoted_price_cents);

const expectedCurrency =
  String(sponsorRequest.currency || "").toLowerCase();

if (
  !Number.isInteger(expectedAmount) ||
  expectedAmount <= 0 ||
  verifiedSession.amount_total !== expectedAmount ||
  verifiedSession.currency.toLowerCase() !== expectedCurrency
) {
  console.error(
    "Sponsor payment amount or currency mismatch:",
    {
      requestId,
      expectedAmount,
      actualAmount: verifiedSession.amount_total,
      expectedCurrency,
      actualCurrency: verifiedSession.currency,
    }
  );

  throw new Error(
    `Sponsor payment amount mismatch for ${requestId}`
  );
}
  
if (
  sponsorRequest.paid_stripe_session_id &&
  sponsorRequest.paid_stripe_session_id !== stripeSessionId
) {
  console.error(
    "Different Stripe session for sponsor request:",
    {
      requestId,
      existingSessionId:
        sponsorRequest.paid_stripe_session_id,
      incomingSessionId: stripeSessionId,
    }
  );

  throw new Error(
    `Sponsor payment session conflict for ${requestId}`
  );
}

  if (
    sponsorRequest.status !==
    "approved"
  ) {
    console.error(
      "❌ Sponsor request is not approved:",
      requestId
    );
    throw new Error(
  `Paid sponsor request is not approved: ${requestId}`
);
  }

  /*
 * Record the confirmed Stripe payment.
 *
 * Payment confirmation and campaign activation
 * are separate operations.
 * A successful payment must remain traceable
 * even if campaign activation fails.
 */  
const {
  data: paymentResult,
  error: paymentUpdateError,
} = await supabase.rpc("record_sponsor_payment", {
  p_request_id: requestId,
  p_stripe_session_id: stripeSessionId,
});

if (paymentUpdateError) {
  console.error(
    "Sponsor atomic payment recording failed:",
    paymentUpdateError
  );

  throw new Error(
    `Sponsor payment recording failed for ${requestId}`
  );
}

if (
  paymentResult !== "recorded" &&
  paymentResult !== "already_paid"
) {
  console.error(
    "Sponsor payment requires reconciliation:",
    {
      requestId,
      stripeSessionId,
      paymentResult,
    }
  );

  throw new Error(
    `Sponsor payment reconciliation required for ${requestId}: ${paymentResult}`
  );
}

  /*
   * Protezione idempotenza:
   * se Stripe reinvia lo stesso evento,
   * NON dobbiamo creare una seconda campagna
   * né ripartire con altri 30 giorni.
   */
  const {
    data: existingCampaign,
    error: existingCampaignError,
  } = await supabase
    .from("sponsor_campaigns")
    .select("id, status, starts_at, ends_at, placement, portal_token")
    .eq("request_id", requestId)
    .maybeSingle();

  if (existingCampaignError) {
    console.error(
      "❌ Sponsor campaign lookup error:",
      existingCampaignError
    );
    
throw new Error(
  `Sponsor campaign lookup failed for ${requestId}`
);

  }
  
if (existingCampaign) {  

if (
  existingCampaign.status === "active" &&
  existingCampaign.starts_at &&
  existingCampaign.ends_at &&
  new Date(existingCampaign.starts_at).getTime() <= Date.now() &&
  new Date(existingCampaign.ends_at).getTime() > Date.now() &&
  sponsorRequest.activation_status !== "active"
) {

    const { error: syncError } = await supabase
      .from("sponsor_requests")
      .update({
        activation_status: "active",
        updated_at: new Date().toISOString(),
      })
      .eq("id", requestId);

    if (syncError) {
      throw new Error(
        `Sponsor activation sync failed for ${requestId}`
      );
    }
  }

  try {
    await processSponsorActivationEmail(supabase, sponsorRequest, existingCampaign);
  } catch (emailError) {
    console.error("Sponsor outbox processing error:", emailError);
  }
  console.log(
    "Sponsor campaign already exists:",
    existingCampaign.id
  );
  return;
}

  const durationDays =
    Number(
      metadataDurationDays ||
      sponsorRequest.requested_days ||
      sponsorRequest
        .sponsor_plans
        ?.duration_days ||
      30
    );

  const safeDurationDays =
    Number.isFinite(durationDays) &&
    durationDays > 0
      ? durationDays
      : 30;
  
const placement = sponsorRequest.approved_placement || null;

if (metadataPlacement && metadataPlacement !== placement) {
  console.error(
    "Sponsor placement mismatch between Stripe and database:",
    { requestId, metadataPlacement, placement }
  );
  
throw new Error(
  `Sponsor placement mismatch for request ${requestId}`
);

}

  if (!placement) {
    console.error(
      "❌ Missing sponsor placement:",
      requestId
    );
    throw new Error(
  `Missing approved sponsor placement for request ${requestId}`
);
  }
  
if (!sponsorRequest.payment_expires_at) {
  const { error: reviewError } = await supabase
    .from("sponsor_requests")
    .update({
      activation_status: "needs_review",
      updated_at: new Date().toISOString(),
    })
    .eq("id", requestId);

  if (reviewError) {
    throw new Error(
      `Sponsor review status update failed for ${requestId}`
    );
  }

  console.warn(
    "Sponsor activation requires review: missing reservation expiry",
    { requestId }
  );

  return;
}
  
const reservationExpiresAt =
  new Date(sponsorRequest.payment_expires_at);

if (
  !Number.isFinite(reservationExpiresAt.getTime()) ||
  reservationExpiresAt.getTime() <= Date.now()
) {
  const { error: reviewError } = await supabase
    .from("sponsor_requests")
    .update({
      activation_status: "needs_review",
      updated_at: new Date().toISOString(),
    })
    .eq("id", requestId);

  if (reviewError) {
    throw new Error(
      `Sponsor expiry review update failed for ${requestId}`
    );
  }

  console.warn(
    "Sponsor activation requires review: reservation expired or invalid",
    { requestId }
  );

  return;
}

  const startsAt =
    new Date();

  const endsAt =
    new Date(
      startsAt.getTime() +
      safeDurationDays *
        24 *
        60 *
        60 *
        1000
    );

  const company =
    sponsorRequest.company ||
    "Museum Partner";

  const campaignRow = {
    request_id:
      sponsorRequest.id,

    company,

    company_slug:
      slugifyCompany(company),

    portal_token:
  crypto.randomBytes(32).toString("hex"),

    title:
      sponsorRequest
        .sponsor_plans
        ?.name ||
      `${company} Partner`,

    logo_url:
      sponsorRequest.logo_url ||
      null,

    website:
      sponsorRequest.website ||
      null,

    placement,

    status:
      "active",

    starts_at:
      startsAt.toISOString(),

    ends_at:
      endsAt.toISOString(),

    views_count:
      0,

    clicks_count:
      0,

    campaign_image_url:
      null,

    description:
      null,
  };

  const {
    data: campaign,
    error: campaignError,
  } = await supabase
    .from("sponsor_campaigns")
    .insert([campaignRow])
    .select("*")
    .single();
  
if (campaignError) {
  if (campaignError.code === "23505") {
    const {
      data: duplicateCampaign,
      error: duplicateLookupError,
    } = await supabase
      .from("sponsor_campaigns")
      .select("id, status, starts_at, ends_at, placement, portal_token")
      .eq("request_id", requestId)
      .maybeSingle();

    if (duplicateLookupError) {
      throw new Error(
        `Sponsor duplicate lookup failed for ${requestId}`
      );
    }
    
if (duplicateCampaign) {
  const { error: syncError } = await supabase
    .from("sponsor_requests")
    .update({
      activation_status: "active",
      updated_at: new Date().toISOString(),
    })
    .eq("id", requestId);

  if (syncError) {
    throw new Error(
      `Sponsor duplicate activation sync failed for ${requestId}`
    );
  }

  try {
    await processSponsorActivationEmail(supabase, sponsorRequest, duplicateCampaign);
  } catch (emailError) {
    console.error("Sponsor outbox processing error:", emailError);
  }
  console.log(
    "Sponsor campaign already activated:",
    duplicateCampaign.id
  );
  return;
}
  }

  console.error(
    "❌ SPONSOR CAMPAIGN INSERT ERROR:",
    campaignError
  );

  throw new Error(
    `Sponsor campaign activation failed for request ${requestId}`
  );
}
  
const { error: activationUpdateError } =
  await supabase
    .from("sponsor_requests")
    .update({
      activation_status: "active",
      updated_at: new Date().toISOString(),
    })
    .eq("id", requestId);

if (activationUpdateError) {
  console.error(
    "Sponsor activation status update failed:",
    activationUpdateError
  );

  throw new Error(
    `Sponsor activation status update failed for ${requestId}`
  );
}

  console.log(
    "✅ Sponsor campaign activated:",
    {
      campaignId:
        campaign.id,
      requestId:
        sponsorRequest.id,
      placement,
      startsAt:
        campaign.starts_at,
      endsAt:
        campaign.ends_at,
    }
  );
  // Email failures must not invalidate a paid, active campaign.
  try {
    await processSponsorActivationEmail(supabase, sponsorRequest, campaign);
  } catch (emailError) {
    console.error("Sponsor outbox processing error:", emailError);
  }
}

export default async function handler(
  req,
  res
) {
  // Stripe sends server-to-server webhooks, so an Origin check is not
  // appropriate. Enforce Production and verify the Stripe signature instead.
  // Never initialize any SDK, read a body, or mutate LIVE from Preview/local.
  if (process.env.VERCEL_ENV !== "production") {
    return res.status(403).json({
      received: false,
      error: "Webhook unavailable in this environment",
    });
  }
  if (req.method !== "POST") {
    return res
      .status(405)
      .send("Method Not Allowed");
  }

  console.log(
    "📩 Stripe webhook received"
  );

  try {
    const stripeSecretKey =
      process.env.STRIPE_SECRET_KEY;

    const stripeWebhookSecret =
      process.env.STRIPE_WEBHOOK_SECRET;

    const supabaseUrl =
      process.env.SUPABASE_URL;

    const supabaseServiceRoleKey =
      process.env
        .SUPABASE_SERVICE_ROLE_KEY;

    if (!/^(?:sk|rk)_live_/.test(stripeSecretKey || "")) {
      console.error(
        "Production Stripe configuration unavailable"
      );

      return res
        .status(500)
        .json({
          error: "Webhook configuration unavailable",
        });
    }

    if (!stripeWebhookSecret) {
      console.error(
        "❌ Missing STRIPE_WEBHOOK_SECRET"
      );

      return res
        .status(500)
        .json({
          error: "Webhook configuration unavailable",
        });
    }

    if (
      !supabaseUrl ||
      !supabaseServiceRoleKey
    ) {
      console.error(
        "❌ Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY"
      );

      return res
        .status(500)
        .json({
          error: "Webhook configuration unavailable",
        });
    }

    const signature = req.headers?.["stripe-signature"];

    if (typeof signature !== "string" || !signature.trim()) {
      console.error(
        "❌ Missing Stripe-Signature header"
      );

      return res
  .status(400)
  .json({
    error: "Invalid webhook signature",
  });
    }

    const stripe = new Stripe(stripeSecretKey);
    const rawBody = await getRawBody(req);

    let event;

    try {
      event =
        stripe.webhooks
          .constructEvent(
            rawBody,
            signature,
            stripeWebhookSecret
          );
    } catch (err) {
      console.error(
        "❌ STRIPE WEBHOOK SIGNATURE ERROR:",
        err.message
      );

      return res
  .status(400)
  .json({
    error: "Invalid webhook signature",
  });
    }

    // No database client before the signed event is proven LIVE.
    // This also protects the pre-existing sponsor branch, not just photos.
    if (event?.livemode !== true || typeof event.type !== "string") {
      return res.status(400).json({
        received: false,
        error: "Invalid webhook environment",
      });
    }
    if ([
      "checkout.session.completed",
      "checkout.session.async_payment_succeeded",
      "checkout.session.expired",
    ].includes(event.type)) {
      const session = event.data?.object;
      if (session?.object !== "checkout.session" ||
          session.livemode !== true ||
          typeof session.id !== "string" ||
          !/^cs_live_[A-Za-z0-9]+$/.test(session.id)) {
        return res.status(400).json({
          received: false,
          error: "Invalid checkout environment",
        });
      }
    }

    const supabase = createClient(supabaseUrl, supabaseServiceRoleKey);

    /*
     * CHECKOUT COMPLETATO
     */
    if (
  event.type === "checkout.session.completed" ||
  event.type === "checkout.session.async_payment_succeeded"
) {
      const session =
        event.data.object;

      const source =
        session.metadata
          ?.source ||
        "";

      /*
       * SPONSOR
       */
      if (
        source === "sponsor"
      ) {
        console.log(
          "🤝 Sponsor checkout completed:",
          {
            sessionId:
              session.id,
            requestId:
              session.metadata
                ?.requestId ||
              null,
            paymentStatus:
              session.payment_status ||
              null,
          }
        );

        /*
         * Attiviamo solo se Stripe
         * conferma realmente il pagamento.
         */
        if (
          session.payment_status ===
          "paid"
        ) {
          await activateSponsorCampaign(
            supabase,
            stripe,
            {
              requestId:
                session.metadata
                  ?.requestId ||
                session
                  .client_reference_id ||
                null,

              placement:
                session.metadata
                  ?.placement ||
                null,

              durationDays:
                session.metadata
                  ?.durationDays ||
                null,
              stripeSessionId: session.id,
            }
          );
        } else {
          console.log(
            "ℹ️ Sponsor checkout completed but payment is not yet paid"
          );
        }
      }

      /*
       * FOTO / MEMORY
       */
      else if (source === "immersive_app") {
        if (session.payment_status === "paid") {
          await recordRegisteredPhotoPayment(
            supabase,
            stripe,
            event,
            stripeSecretKey
          );
        } else if (
          event.type === "checkout.session.completed" &&
          session.payment_status === "unpaid"
        ) {
          // A delayed payment may emit async_payment_succeeded later.
          // No database write or slot confirmation is permitted yet.
          console.log("Photo checkout completed awaiting payment", {
            sessionId: session.id,
          });
        } else {
          console.warn("Unexpected photo checkout payment status", {
            sessionId: session.id,
            eventType: event.type,
          });
          throw new Error("Photo checkout payment requires reconciliation");
        }
      }
    }

    /*
     * PAYMENT INTENT
     */
    
if (event.type === "payment_intent.succeeded") {
  const paymentIntent = event.data.object;

  const source = paymentIntent.metadata?.source || "";

  if (source === "sponsor") {
    console.log(
      "🤝 Sponsor PaymentIntent succeeded — handled by Checkout Session",
      {
        paymentIntentId: paymentIntent.id,
        requestId: paymentIntent.metadata?.requestId || null,
      }
    );
  } else {
    console.log(
      "ℹ️ PaymentIntent succeeded — photo payment handled by Checkout Session",
      {
        paymentIntentId: paymentIntent.id,
        source,
        slotCode: paymentIntent.metadata?.slotCode || null,
      }
    );
  }
}

    /*
     * CHECKOUT SCADUTO
     */
    if (
      event.type ===
      "checkout.session.expired"
    ) {
      const session =
        event.data.object;

      const source =
        session.metadata
          ?.source ||
        "";

      /*
       * Per gli sponsor non liberiamo
       * alcuno slot fotografico.
       * La richiesta rimane approved/pending
       * e potrà generare una nuova Checkout.
       */
      if (
        source === "sponsor"
      ) {
        console.log(
          "⌛ Sponsor Checkout expired:",
          {
            sessionId:
              session.id,
            requestId:
              session.metadata
                ?.requestId ||
              null,
          }
        );
      } else if (source === "immersive_app") {
        const sessionId = session.id;
        const slotCode = session.metadata?.slotCode;
        const reservationId = session.metadata?.reservationId;
        const stripeMode = /^(?:sk|rk)_(live|test)_/.exec(stripeSecretKey)?.[1];
        const expectedLiveMode = stripeMode === "live";

        // A signed expiry event may release only an unpaid photo checkout
        // whose exact session, reservation and slot are registered.
        if (
          session.object !== "checkout.session" ||
          !stripeMode ||
          typeof sessionId !== "string" ||
          !/^cs_(live|test)_[A-Za-z0-9]+$/.test(sessionId) ||
          !sessionId.startsWith(`cs_${stripeMode}_`) ||
          session.livemode !== expectedLiveMode ||
          event.livemode !== expectedLiveMode ||
          session.mode !== "payment" ||
          session.status !== "expired" ||
          session.payment_status !== "unpaid" ||
          typeof slotCode !== "string" ||
          !slotCode.trim() ||
          slotCode.length > 100 ||
          session.client_reference_id !== slotCode ||
          typeof reservationId !== "string" ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(reservationId)
        ) {
          console.warn("Photo checkout expiry has inconsistent identity or state");
          throw new Error("Photo checkout expiry requires reconciliation");
        }

        const { data: result, error } = await supabase.rpc(
          "expire_registered_app_checkout",
          {
            p_stripe_session_id: sessionId,
            p_reservation_id: reservationId,
            p_slot_code: slotCode,
          }
        );

        if (error) {
          console.error("Registered photo checkout expiry failed");
          throw new Error("Photo checkout expiry database operation failed");
        }

        if (result === "expired" || result === "already_expired") {
          console.log("Registered photo checkout expiry processed", {
            sessionId,
            result,
          });
        } else {
          // Unregistered, conflicting or unresolved sessions are never
          // allowed to release a slot. Keep the webhook retryable for review.
          console.warn("Photo checkout expiry requires reconciliation", {
            sessionId,
            slotCode,
            reservationId,
            result: result === "needs_review" ? "needs_review" : "unexpected_result",
          });
          throw new Error("Photo checkout expiry requires reconciliation");
        }
      } else {
        // Other Stripe products must never enter the photographic slot flow.
        console.log("Unrelated checkout expiry ignored");
      }
    }

    return res
      .status(200)
      .json({
        received: true,
      });
  } catch (err) {
    console.error(
      "❌ STRIPE WEBHOOK FATAL ERROR:",
      err.message
    );

    return res
  .status(500)
  .json({
    received: false,
    error: "Webhook processing failed",
  });
  }
}
