import crypto from "node:crypto";

// Compatible with the existing admin-login token, with a stricter format check.
export function validCertificateAdminSession(req, secret = process.env.ADMIN_SESSION_SECRET, now = Date.now()) {
  const cookie = req.headers?.cookie;
  if (typeof cookie !== "string" || typeof secret !== "string" || !secret) return false;
  const tokens = cookie.split(";").map(v => v.trim())
    .filter(v => v.startsWith("thm_admin_session="))
    .map(v => v.slice("thm_admin_session=".length));
  if (tokens.length !== 1 || !/^\d{13}\.[0-9a-f]{64}$/.test(tokens[0])) return false;
  const [stamp, hex] = tokens[0].split(".");
  const age = now - Number(stamp);
  if (!Number.isFinite(age) || age < 0 || age > 8 * 60 * 60 * 1000) return false;
  const expected = crypto.createHmac("sha256", secret).update(stamp).digest();
  return crypto.timingSafeEqual(Buffer.from(hex, "hex"), expected);
}

export function certificateAdminRequestError(req, env = process.env.VERCEL_ENV) {
  if (req.method !== "POST") return { status: 405, error: "Method not allowed" };
  if (env !== "production") return { status: 503, error: "Certificate service unavailable in this environment" };
  if (!validCertificateAdminSession(req)) return { status: 401, error: "Unauthorized" };
  const host = req.headers?.host;
  if (!["www.thehumanmosaic.art", "thehumanmosaic.art"].includes(host)
      || req.headers?.origin !== `https://${host}`) {
    return { status: 403, error: "Invalid origin" };
  }
  const type = String(req.headers?.["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") return { status: 415, error: "Unsupported content type" };
  return null;
}
