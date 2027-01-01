// The active public museum and central serverless project are separate
// origins. Do not select the live API simply because Vite built a production
// bundle: a Vercel Preview may also be a production-mode build.
const LIVE_APP_ORIGIN = "https://the-human-mosaic-immersive-app.vercel.app";
const LIVE_API_ORIGIN = "https://www.thehumanmosaic.art";
const STRIPE_CHECKOUT_ORIGIN = "https://checkout.stripe.com";

const CHECKOUT_PATHS = Object.freeze({
  create: "/api/create-app-checkout-session",
  verify: "/api/verify-payment",
});

export function isCheckoutAvailable(origin = globalThis.location?.origin) {
  // Strict equality; no wildcard *.vercel.app, no automatic live fallback.
  return origin === LIVE_APP_ORIGIN;
}

export function getCheckoutApiUrl(action, origin = globalThis.location?.origin) {
  if (!Object.hasOwn(CHECKOUT_PATHS, action)) {
    throw new Error("Unsupported checkout operation.");
  }
  if (!isCheckoutAvailable(origin)) {
    throw new Error(
      "Secure checkout is unavailable in this environment. Please use the official museum."
    );
  }
  return LIVE_API_ORIGIN + CHECKOUT_PATHS[action];
}

export function readCheckoutRedirect(data, now = Date.now()) {
  // Only accept a live Stripe URL from the central backend. Never redirect
  // to a URL supplied by the browser or a generic response.
  if (!data || typeof data !== "object" ||
      typeof data.url !== "string" ||
      typeof data.sessionId !== "string" ||
      !/^cs_live_[A-Za-z0-9]+$/.test(data.sessionId) ||
      !Number.isSafeInteger(data.expiresAt) ||
      !Number.isFinite(now) ||
      data.expiresAt * 1000 <= now) {
    throw new Error("Stripe did not return a valid active checkout.");
  }
  let url;
  try {
    url = new URL(data.url);
  } catch {
    throw new Error("Stripe did not return a valid checkout address.");
  }
  if (url.origin !== STRIPE_CHECKOUT_ORIGIN ||
      url.username || url.password) {
    throw new Error("Stripe did not return a trusted checkout address.");
  }
  return {
    url: url.href,
    sessionId: data.sessionId,
    expiresAt: data.expiresAt,
  };
}
