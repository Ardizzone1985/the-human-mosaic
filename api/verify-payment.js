import Stripe from "stripe";
import { createClient } from "@supabase/supabase-js";

// Do not initialize SDKs on Preview/local, even if those deployments
// contain production credentials. Match the centralized checkout gate.
let stripe;
let supabaseAdmin;
function initializeProductionClients() {
  if (
    process.env.VERCEL_ENV !== "production" ||
    !/^(?:sk|rk)_live_/.test(process.env.STRIPE_SECRET_KEY || "") ||
    !process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY
  ) {
    throw new Error("Production verification configuration unavailable");
  }
  if (!stripe || !supabaseAdmin) {
    stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
    supabaseAdmin = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY
    );
  }
}

const ALLOWED_ORIGIN = "https://the-human-mosaic-immersive-app.vercel.app";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_ID = /^cs_live_[A-Za-z0-9]+$/;

class VerificationError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
function requireCondition(condition, status, message) {
  if (!condition) throw new VerificationError(status, message);
}
function conflict() {
  return new VerificationError(
    409,
    "The payment does not match an available registered reservation. Please contact support if needed."
  );
}
function pending(res) {
  return res.status(202).json({
    success: false,
    paymentConfirmed: false,
    webhookPending: true,
    message: "Payment received. Final confirmation is still being processed.",
  });
}

function readContract(row, user, sessionId, slotCode) {
  const request = row.checkout_request;
  const metadata = request?.metadata;
  const item = request?.line_items?.[0];
  const amount = item?.price_data?.unit_amount;
  const expiry = request?.expires_at;

  if (
    !UUID.test(row.id || "") ||
    !UUID.test(row.reservation_id || "") ||
    row.user_id !== user.id ||
    row.stripe_session_id !== sessionId ||
    row.slot_code !== slotCode ||
    !["open", "completed"].includes(row.status) ||
    row.stripe_idempotency_key !== `thm-app-checkout-${row.id}` ||
    !Number.isFinite(Date.parse(row.creation_started_at)) ||
    !request || request.mode !== "payment" ||
    request.client_reference_id !== slotCode ||
    !metadata || metadata.source !== "immersive_app" ||
    metadata.checkoutId !== row.id ||
    metadata.reservationId !== row.reservation_id ||
    metadata.userId !== user.id ||
    metadata.slotCode !== slotCode ||
    !["Identity", "Love", "Creativity"].includes(metadata.room) ||
    typeof metadata.wall !== "string" || !metadata.wall ||
    typeof metadata.section !== "string" || !metadata.section ||
    !["gallery", "wizard"].includes(metadata.checkoutFlow) ||
    !["true", "false"].includes(metadata.earlyAccess) ||
    typeof metadata.formattedPrice !== "string" ||
    !metadata.formattedPrice ||
    !Array.isArray(request.line_items) || request.line_items.length !== 1 ||
    item?.quantity !== 1 ||
    item?.price_data?.currency !== "eur" ||
    !Number.isSafeInteger(amount) || amount <= 0 || amount > 2147483647 ||
    !Number.isSafeInteger(expiry) || expiry <= 0 ||
    Date.parse(row.expires_at) !== expiry * 1000
  ) throw conflict();

  // A paid session may be verified after its original expiration timestamp.
  // Its current paid status and exact registered reservation are authoritative.
  return { metadata, amount, expiry, currency: "eur" };
}

function checkStripeSession(session, sessionId, slotCode, contract) {
  if (
    !session ||
    session.id !== sessionId ||
    session.object !== "checkout.session" ||
    session.livemode !== true ||
    session.mode !== "payment" ||
    session.client_reference_id !== slotCode ||
    session.amount_total !== contract.amount ||
    session.currency !== contract.currency ||
    session.expires_at !== contract.expiry ||
    !session.metadata
  ) throw conflict();

  // Compare the entire server-persisted metadata contract, not browser input.
  for (const [field, value] of Object.entries(contract.metadata)) {
    if (typeof value !== "string" || session.metadata[field] !== value) {
      throw conflict();
    }
  }

  if (session.payment_status !== "paid") {
    throw new VerificationError(402, "Payment not completed");
  }
  if (session.status !== "complete") throw conflict();
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", ALLOWED_ORIGIN);
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Vary", "Origin");
  res.setHeader("Cache-Control", "no-store");

  // Origin is a browser routing constraint, not user authentication.
  // Both checks must pass before SDK initialization or any provider access.
  if (process.env.VERCEL_ENV !== "production" ||
      req.headers?.origin !== ALLOWED_ORIGIN) {
    return res.status(403).json({
      success: false,
      paymentConfirmed: false,
      error: "Payment verification unavailable in this environment",
    });
  }
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") {
    return res.status(405).json({
      success: false,
      paymentConfirmed: false,
      error: "Method not allowed",
    });
  }

  let stage = "authentication";
  try {
    const authorization = req.headers?.authorization;
    requireCondition(
      typeof authorization === "string" &&
      authorization.startsWith("Bearer ") &&
      authorization.slice(7).trim(),
      401,
      "Authentication required"
    );
    stage = "input";
    const body = req.body;
    requireCondition(body && typeof body === "object" && !Array.isArray(body),
      400, "Invalid payment verification data");
    const { session_id: sessionId, slotCode } = body;
    requireCondition(
      typeof sessionId === "string" &&
      sessionId.length <= 255 && SESSION_ID.test(sessionId) &&
      typeof slotCode === "string" &&
      slotCode.trim() && slotCode.length <= 100,
      400,
      "Invalid payment verification data"
    );
    stage = "configuration";
    initializeProductionClients();

    stage = "authentication";
    const { data: authData, error: authError } =
      await supabaseAdmin.auth.getUser(authorization.slice(7));
    const user = authData?.user;
    requireCondition(!authError && UUID.test(user?.id || ""),
      401, "Invalid or expired authentication");

    // Authenticate ownership before retrieving anything from Stripe.
    // Unknown or another user's session IDs receive the same generic response.
    stage = "registry";
    const { data: row, error: checkoutError } = await supabaseAdmin
      .from("app_checkout_sessions")
      .select("id,reservation_id,slot_code,user_id,stripe_session_id,status,expires_at,stripe_idempotency_key,checkout_request,creation_started_at")
      .eq("stripe_session_id", sessionId)
      .eq("user_id", user.id)
      .maybeSingle();
    if (checkoutError) throw new Error("Checkout lookup failed");
    requireCondition(row && row.user_id === user.id,
      403, "Payment verification unavailable for this account");

    stage = "contract";
    const contract = readContract(row, user, sessionId, slotCode);

    stage = "stripe";
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    checkStripeSession(session, sessionId, slotCode, contract);

    stage = "payment-ledger";
    const { data: payment, error: paymentError } = await supabaseAdmin
      .from("stripe_payments")
      .select("stripe_session_id,reservation_id,slot_code,payment_status,amount_total,currency,note")
      .eq("stripe_session_id", sessionId)
      .maybeSingle();
    if (paymentError) throw new Error("Payment ledger lookup failed");
    if (payment && (
      payment.stripe_session_id !== sessionId ||
      payment.reservation_id !== row.reservation_id ||
      payment.slot_code !== slotCode ||
      payment.payment_status !== "paid" ||
      payment.amount_total !== contract.amount ||
      payment.currency !== contract.currency ||
      payment.note !== "confirmed"
    )) throw conflict();

    stage = "reservation";
    const { data: slot, error: slotError } = await supabaseAdmin
      .from("slots")
      .select("id,room,wall,section,slot_code,status,reserved_by,reservation_id,submission_id,payment_confirmed,payment_confirmed_at")
      .eq("slot_code", slotCode)
      .maybeSingle();
    if (slotError) throw new Error("Reservation lookup failed");
    requireCondition(slot, 404, "Reserved position not found");
    requireCondition(slot.reserved_by === user.id,
      403, "Payment verification unavailable for this account");
    if (
      slot.slot_code !== slotCode ||
      slot.reservation_id !== row.reservation_id ||
      slot.status !== "reserved" ||
      slot.submission_id !== null ||
      slot.room !== contract.metadata.room ||
      slot.wall !== contract.metadata.wall ||
      slot.section !== contract.metadata.section
    ) throw conflict();

    // During the atomic webhook commit, the earlier registry snapshot may
    // be open while a later ledger read already sees the confirmed payment.
    // Return a retryable pending result, never early upload permission.
    if (row.status === "open") return pending(res);

    if (
      row.status !== "completed" ||
      !payment ||
      slot.payment_confirmed !== true ||
      !Number.isFinite(Date.parse(slot.payment_confirmed_at))
    ) throw conflict();

    // No DB writes, no RPC, no reservation renewal. Only the exact registered
    // Stripe payment + confirmed ledger + paid current reservation succeeds.
    return res.status(200).json({
      success: true,
      paymentConfirmed: true,
      sessionId: session.id,
      customerEmail: session.customer_details?.email || user.email || null,
      slot: {
        room: slot.room,
        wall: slot.wall,
        section: slot.section,
        slotCode: slot.slot_code,
        status: slot.status,
        paymentConfirmedAt: slot.payment_confirmed_at,
      },
      checkout: {
        amountTotal: contract.amount,
        currency: contract.currency,
        formattedPrice: contract.metadata.formattedPrice,
        earlyAccess: contract.metadata.earlyAccess === "true",
      },
    });
  } catch (error) {
    console.error("APP PAYMENT VERIFICATION ERROR", {
      stage,
      type: error instanceof VerificationError ? "rejected" : "operation_failed",
    });
    if (error instanceof VerificationError) {
      return res.status(error.status).json({
        success: false,
        paymentConfirmed: false,
        error: error.message,
      });
    }
    return res.status(503).json({
      success: false,
      paymentConfirmed: false,
      error: "Payment verification temporarily unavailable. Please try again.",
    });
  }
}
