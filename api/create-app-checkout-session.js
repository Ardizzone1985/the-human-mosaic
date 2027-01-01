import Stripe from "stripe";
import { createClient } from "@supabase/supabase-js";

// Do not initialize SDKs on Preview or local deployments.
let stripe;
let supabaseAdmin;
function initializeProductionClients() {
  if (!/^(?:sk|rk)_live_/.test(process.env.STRIPE_SECRET_KEY || "") ||
    !process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error("Production checkout configuration unavailable");
  }
  if (!stripe || !supabaseAdmin) {
    stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
    supabaseAdmin = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY
    );
  }
}

const APP_URL = "https://the-human-mosaic-immersive-app.vercel.app";
const ALLOWED_ORIGIN = APP_URL;
const EARLY_ACCESS_LIMIT = 1000;
const RESERVATION_MS = 35 * 60 * 1000;
// Stripe requires at least 30 minutes at creation; leave processing headroom.
const CHECKOUT_SECONDS = 32 * 60;
const MIN_CHECKOUT_SECONDS = 30 * 60;
const SESSION_ID = /^cs_(live|test)_[A-Za-z0-9]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class CheckoutError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
function requireCondition(condition, status, message) {
  if (!condition) throw new CheckoutError(status, message);
}
function blocked() {
  return new CheckoutError(409, "Checkout cannot be resumed safely. Please contact support if the problem persists.");
}
function scalar(value) {
  return (
    (typeof value === "string" ||
      (typeof value === "number" && Number.isSafeInteger(value))) &&
    String(value).trim().length > 0 &&
    String(value).length <= 100
  );
}
function text(value) {
  return typeof value === "string" ? value.slice(0, 500) : "";
}
function priceFor(room, early) {
  return early
    ? (room === "Creativity" ? 10 : 5)
    : (room === "Creativity" ? 20 : 15);
}
function formatPrice(price, early) {
  return early
    ? `€${price} — early access participation fee`
    : `€${price} — one-time participation fee`;
}
function returnUrls(room, slotCode, flow) {
  const slot = encodeURIComponent(slotCode);
  if (flow === "gallery") {
    const prefix = `${APP_URL}/?room=${encodeURIComponent(room)}`;
    return {
      success_url: `${prefix}&galleryPayment=success&session_id={CHECKOUT_SESSION_ID}&slotCode=${slot}`,
      cancel_url: `${prefix}&galleryPayment=cancelled&slotCode=${slot}`,
    };
  }
  return {
    success_url: `${APP_URL}/?payment=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${APP_URL}/?payment=cancelled&slotCode=${slot}`,
  };
}

async function getEarlyAccess() {
  const { data, error } = await supabaseAdmin
    .rpc("get_public_mosaic_stats").single();
  if (error || !data) throw new Error("Stats unavailable");
  const raw = data.total_memories;
  if (!(typeof raw === "number" ||
      (typeof raw === "string" && /^[0-9]+$/.test(raw)))) {
    throw new Error("Invalid approved photos count");
  }
  const total = Number(raw);
  if (!Number.isSafeInteger(total) || total < 0) {
    throw new Error("Invalid approved photos count");
  }
  return total < EARLY_ACCESS_LIMIT;
}

async function rpc(name, args) {
  const { data, error } = await supabaseAdmin.rpc(name, args);
  if (error) throw new Error("Checkout database operation failed");
  return data;
}
function oneRow(data) {
  if (!Array.isArray(data) || data.length !== 1 || !data[0]) {
    throw new Error("Unexpected checkout database response");
  }
  return data[0];
}

function validatePreparation(prepared, identity, reservationTime) {
  const request = prepared.checkout_request;
  const key = prepared.stripe_idempotency_key;
  const started = Date.parse(prepared.creation_started_at);
  const now = Date.now();
  const m = request?.metadata;
  const flow = identity.flow;
  const early = m?.earlyAccess === "true";
  const price = priceFor(identity.room, early);
  const item = request?.line_items?.[0];
  const urls = returnUrls(identity.room, identity.slotCode, flow);

  // The persisted request, not the current browser input or current prices,
  // is the authority for retries. Only replay this checkout's own payload.
  if (
    key !== `thm-app-checkout-${identity.checkoutId}` ||
    !Number.isFinite(started) || started > now ||
    started <= now - RESERVATION_MS ||
    !request || request.mode !== "payment" ||
    request.client_reference_id !== identity.slotCode ||
    !Array.isArray(request.payment_method_types) ||
    request.payment_method_types.length !== 2 ||
    !request.payment_method_types.includes("card") ||
    !request.payment_method_types.includes("paypal") ||
    !m || m.source !== "immersive_app" ||
    m.checkoutId !== identity.checkoutId ||
    m.userId !== identity.userId ||
    m.reservationId !== identity.reservationId ||
    m.slotCode !== identity.slotCode ||
    m.room !== identity.room || m.wall !== identity.wall ||
    m.section !== identity.section || m.spot !== identity.spot ||
    m.checkoutFlow !== flow ||
    !["true", "false"].includes(m.earlyAccess) ||
    m.formattedPrice !== formatPrice(price, early) ||
    !Array.isArray(request.line_items) || request.line_items.length !== 1 ||
    item?.quantity !== 1 || item?.price_data?.currency !== "eur" ||
    item?.price_data?.unit_amount !== price * 100 ||
    item?.price_data?.product_data?.name !== `The Human Mosaic - ${identity.room} Room` ||
    request.success_url !== urls.success_url ||
    request.cancel_url !== urls.cancel_url ||
    !Number.isSafeInteger(request.expires_at) ||
    request.expires_at * 1000 <= now ||
    request.expires_at * 1000 > reservationTime + RESERVATION_MS
  ) throw blocked();

  const intentMetadata = request.payment_intent_data?.metadata;
  if (!intentMetadata ||
    Object.keys(intentMetadata).length !== Object.keys(m).length ||
    Object.entries(m).some(([field, value]) => intentMetadata[field] !== value)) {
    throw blocked();
  }

  return { request, key, price, early, formattedPrice: m.formattedPrice };
}

function validSessionId(id) {
  // Ensure the ID belongs to the configured Stripe environment.
  const key = process.env.STRIPE_SECRET_KEY || "";
  const mode = /^(?:sk|rk)_(live|test)_/.exec(key)?.[1];
  return typeof id === "string" && SESSION_ID.test(id) &&
    Boolean(mode) && id.startsWith(`cs_${mode}_`);
}
function validCheckoutUrl(value) {
  try {
    const u = new URL(value);
    return u.origin === "https://checkout.stripe.com" &&
      !u.username && !u.password;
  } catch {
    return false;
  }
}
function validateSession(session, prepared, expectedId = null) {
  const request = prepared.request;
  if (
    !validSessionId(session?.id) ||
    (expectedId !== null && session.id !== expectedId) ||
    session.livemode !== session.id.startsWith("cs_live_") ||
    session.mode !== "payment" ||
    session.status !== "open" ||
    session.payment_status !== "unpaid" ||
    session.client_reference_id !== request.client_reference_id ||
    session.currency !== "eur" ||
    session.amount_total !== prepared.price * 100 ||
    session.expires_at !== request.expires_at ||
    session.expires_at * 1000 <= Date.now() ||
    !validCheckoutUrl(session.url)
  ) throw blocked();
  for (const [key, value] of Object.entries(request.metadata)) {
    if (session.metadata?.[key] !== value) throw blocked();
  }
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", ALLOWED_ORIGIN);
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Vary", "Origin");
  res.setHeader("Cache-Control", "no-store");

  // Vercel Preview may share production credentials. Fail closed before
  // invoking any provider SDK or database operation. The Origin check is a
  // browser routing constraint, not a substitute for bearer authentication.
  if (process.env.VERCEL_ENV !== "production" ||
    req.headers?.origin !== ALLOWED_ORIGIN) {
    return res.status(403).json({ error: "Checkout unavailable in this environment" });
  }
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  let stage = "authentication";
  try {
    const authorization = req.headers?.authorization;
    requireCondition(typeof authorization === "string" &&
      authorization.startsWith("Bearer ") && authorization.slice(7).trim(),
      401, "Authentication required");
    initializeProductionClients();
    const { data: authData, error: authError } =
      await supabaseAdmin.auth.getUser(authorization.slice(7));
    const user = authData?.user;
    requireCondition(!authError && UUID.test(user?.id || ""),
      401, "Invalid or expired authentication");

    stage = "input";
    const body = req.body;
    requireCondition(body && typeof body === "object" && !Array.isArray(body),
      400, "Invalid checkout data");
    const { room, wall, section, spot, slotCode, note,
      reservationId: requestedReservationId, checkoutFlow: flow } = body;
    requireCondition(["Identity", "Love", "Creativity"].includes(room) &&
      typeof wall === "string" && scalar(wall) &&
      typeof section === "string" && scalar(section) &&
      typeof spot === "string" && scalar(spot) &&
      typeof slotCode === "string" && scalar(slotCode) &&
      typeof requestedReservationId === "string" && UUID.test(requestedReservationId) &&
      ["wizard", "gallery"].includes(flow) &&
      (note === undefined || typeof note === "string"),
      400, "Invalid checkout data");

    stage = "profile";
    const { data: profile, error: profileError } = await supabaseAdmin
      .from("user_profiles").select("id,first_name,last_name,country")
      .eq("id", user.id).maybeSingle();
    if (profileError) throw new Error("Profile lookup failed");
    requireCondition(profile?.id === user.id && typeof user.email === "string" &&
      user.email.trim(), 403, "A registered profile is required");

    stage = "reservation";
    const { data: slot, error: slotError } = await supabaseAdmin
      .from("slots")
      .select("id,room,wall,section,row_number,col_number,slot_code,status,reserved_at,reserved_by,reservation_id,payment_confirmed,payment_confirmed_at,submission_id")
      .eq("slot_code", slotCode).maybeSingle();
    if (slotError) throw new Error("Slot lookup failed");
    requireCondition(slot, 404, "Slot not found");
    requireCondition(
      Number.isSafeInteger(slot.row_number) && slot.row_number >= 0 &&
      Number.isSafeInteger(slot.col_number) && slot.col_number >= 0,
      409, "Slot coordinates are unavailable");
    const canonicalSpot = `R${slot.row_number}-C${slot.col_number}`;
    requireCondition(slot.slot_code === slotCode && slot.room === room &&
      slot.wall === wall && slot.section === section && spot === canonicalSpot,
      409, "Slot details do not match");
    requireCondition(slot.reservation_id === requestedReservationId,
      409, "Reservation identity has changed");
    let reservationTime = Date.parse(slot.reserved_at);
    const checkedAt = Date.now();
    requireCondition(slot.status === "reserved" && slot.reserved_by === user.id &&
      slot.payment_confirmed === false && slot.payment_confirmed_at === null &&
      slot.submission_id === null && UUID.test(slot.reservation_id || "") &&
      Number.isFinite(reservationTime) && reservationTime <= checkedAt &&
      reservationTime > checkedAt - RESERVATION_MS,
      409, "Reservation is unavailable or expired");

    const reservationId = requestedReservationId;
    const baseArgs = {
      p_reservation_id: reservationId,
      p_slot_code: slotCode,
      p_user_id: user.id,
    };

    // Look up an existing registry entry first so an inability to read stats
    // will not block a retry or create an unprepared claim.
    stage = "registry-preflight";
    const { data: prior, error: priorError } = await supabaseAdmin
      .from("app_checkout_sessions").select("id")
      .eq("reservation_id", reservationId).maybeSingle();
    if (priorError) throw new Error("Checkout lookup failed");
    const earlyForNew = prior ? null : await getEarlyAccess();

    stage = "claim";
    const claim = oneRow(await rpc("claim_app_checkout_session", baseArgs));
    if (!["claimed", "existing"].includes(claim.claim_status) ||
      !UUID.test(claim.checkout_id || "")) throw blocked();

    const checkoutId = claim.checkout_id;
    const identity = {
      checkoutId, reservationId, slotCode, userId: user.id,
      room, wall, section, spot: canonicalSpot, flow,
    };
    const checkoutArgs = { ...baseArgs, p_checkout_id: checkoutId };
    let preparedRecord;
    let registeredSessionId = null;
    let registeredExpiry = null;

    if (claim.claim_status === "claimed") {
      if (claim.checkout_status !== "creating" || claim.stripe_session_id !== null ||
        typeof earlyForNew !== "boolean") throw blocked();

      stage = "refresh-once";
      const refreshedAt = new Date();
      const { data: refreshed, error: refreshError } = await supabaseAdmin
        .from("slots").update({ reserved_at: refreshedAt.toISOString() })
        .eq("id", slot.id)
        .eq("slot_code", slotCode)
        .eq("reservation_id", reservationId)
        .eq("reserved_by", user.id)
        .eq("status", "reserved")
        .eq("payment_confirmed", false)
        .is("payment_confirmed_at", null)
        .is("submission_id", null)
        .eq("reserved_at", slot.reserved_at)
        .gt("reserved_at", new Date(refreshedAt.getTime() - RESERVATION_MS).toISOString())
        .lte("reserved_at", refreshedAt.toISOString())
        .select("id,reservation_id,reserved_at");
      if (refreshError) throw new Error("Reservation refresh failed");
      if (refreshed?.length !== 1 || refreshed[0].id !== slot.id ||
        refreshed[0].reservation_id !== reservationId ||
        Date.parse(refreshed[0].reserved_at) !== refreshedAt.getTime()) throw blocked();
      reservationTime = refreshedAt.getTime();

      const price = priceFor(room, earlyForNew);
      const metadata = {
        source: "immersive_app",
        checkoutId,
        checkoutFlow: flow,
        userId: user.id,
        room: slot.room,
        wall: slot.wall,
        section: slot.section,
        // Derive coordinates from the canonical database slot, not the browser.
        spot: canonicalSpot,
        slotCode,
        reservationId,
        fullName: text(`${profile.first_name || ""} ${profile.last_name || ""}`.trim()),
        email: text(user.email),
        country: text(profile.country),
        note: text(note),
        formattedPrice: formatPrice(price, earlyForNew),
        earlyAccess: earlyForNew ? "true" : "false",
      };
      const proposed = {
        payment_method_types: ["card", "paypal"],
        mode: "payment",
        client_reference_id: slotCode,
        customer_email: user.email,
        expires_at: Math.floor(reservationTime / 1000) + CHECKOUT_SECONDS,
        line_items: [{
          price_data: {
            currency: "eur",
            product_data: { name: `The Human Mosaic - ${room} Room` },
            unit_amount: price * 100,
          },
          quantity: 1,
        }],
        metadata,
        payment_intent_data: { metadata },
        ...returnUrls(room, slotCode, flow),
      };
      stage = "prepare";
      preparedRecord = oneRow(await rpc("prepare_app_checkout_attempt", {
        ...checkoutArgs, p_checkout_request: proposed,
      }));
      if (preparedRecord.prepare_status !== "prepared") throw blocked();
    } else {
      stage = "existing";
      const { data: row, error: rowError } = await supabaseAdmin
        .from("app_checkout_sessions")
        .select("id,reservation_id,slot_code,user_id,status,stripe_session_id,expires_at,stripe_idempotency_key,checkout_request,creation_started_at")
        .eq("id", checkoutId).maybeSingle();
      if (rowError) throw new Error("Checkout lookup failed");
      if (!row || row.id !== checkoutId || row.reservation_id !== reservationId ||
        row.slot_code !== slotCode || row.user_id !== user.id ||
        !["creating", "open"].includes(row.status)) throw blocked();

      // An existing but unprepared claim may still be in flight. Never take
      // over that claim, generate another key, or refresh its reservation.
      if (!row.stripe_idempotency_key || !row.checkout_request ||
        !row.creation_started_at) throw blocked();

      // Re-read reservation time: the winning claim may have refreshed it
      // after this request's first read.
      const { data: current, error: currentError } = await supabaseAdmin
        .from("slots")
        .select("id,reservation_id,reserved_by,reserved_at,status,payment_confirmed,payment_confirmed_at,submission_id")
        .eq("id", slot.id).maybeSingle();
      if (currentError) throw new Error("Reservation lookup failed");
      reservationTime = Date.parse(current?.reserved_at);
      const now = Date.now();
      if (!current || current.reservation_id !== reservationId ||
        current.reserved_by !== user.id || current.status !== "reserved" ||
        current.payment_confirmed !== false || current.payment_confirmed_at !== null ||
        current.submission_id !== null || !Number.isFinite(reservationTime) ||
        reservationTime > now || reservationTime <= now - RESERVATION_MS) throw blocked();

      if (row.status === "open") {
        if (!validSessionId(row.stripe_session_id) ||
          !Number.isFinite(Date.parse(row.expires_at))) throw blocked();
        registeredSessionId = row.stripe_session_id;
        registeredExpiry = Date.parse(row.expires_at);
        preparedRecord = row;
      } else {
        if (row.stripe_session_id !== null) throw blocked();
        // Reconfirm slot ownership and immutable persisted values in the RPC
        // before replaying an uncertain creation with the original key.
        preparedRecord = oneRow(await rpc("prepare_app_checkout_attempt", {
          ...checkoutArgs, p_checkout_request: row.checkout_request,
        }));
        if (preparedRecord.prepare_status !== "existing") throw blocked();
      }
    }

    stage = "validate-preparation";
    const prepared = validatePreparation(preparedRecord, identity, reservationTime);
    if (registeredSessionId !== null &&
      registeredExpiry !== prepared.request.expires_at * 1000) throw blocked();
    let session;
    if (registeredSessionId !== null) {
      stage = "stripe-retrieve";
      session = await stripe.checkout.sessions.retrieve(registeredSessionId);
    } else {
      if (claim.claim_status === "claimed" &&
        prepared.request.expires_at - Math.ceil(Date.now() / 1000) < MIN_CHECKOUT_SECONDS) {
        throw blocked();
      }
      stage = "stripe-create";
      // Retries submit the exact original persisted request and key. No
      // replacement key, altered expiry, or automatic slot release on failure.
      session = await stripe.checkout.sessions.create(prepared.request, {
        idempotencyKey: prepared.key,
      });
      if (!validSessionId(session?.id)) throw blocked();
      if (claim.claim_status === "existing") {
        // An idempotent response may contain a historical snapshot.
        const returnedId = session.id;
        stage = "stripe-retrieve-replayed";
        session = await stripe.checkout.sessions.retrieve(returnedId);
        if (session?.id !== returnedId) throw blocked();
      }
    }

    stage = "validate-session";
    validateSession(session, prepared, registeredSessionId);
    stage = "finalize";
    const finalStatus = await rpc("finalize_app_checkout_session", {
      ...checkoutArgs,
      p_stripe_session_id: session.id,
      p_expires_at: new Date(session.expires_at * 1000).toISOString(),
    });
    if (!["finalized", "already_finalized"].includes(finalStatus)) throw blocked();

    // Never return a Stripe URL before successful registry finalization.
    return res.status(200).json({
      url: session.url,
      sessionId: session.id,
      reservationId,
      checkoutId,
      checkoutFlow: flow,
      price: prepared.price,
      formattedPrice: prepared.formattedPrice,
      earlyAccessActive: prepared.early,
      expiresAt: session.expires_at,
    });
  } catch (error) {
    // No tokens, personal details, Stripe IDs, payloads, or raw provider errors.
    console.error("APP STRIPE CHECKOUT ERROR", { stage, type: error instanceof CheckoutError ? "rejected" : "operation_failed" });
    if (error instanceof CheckoutError) {
      return res.status(error.status).json({ error: error.message });
    }
    return res.status(503).json({
      error: "Secure checkout is temporarily unavailable. Please try again.",
    });
  }
}
