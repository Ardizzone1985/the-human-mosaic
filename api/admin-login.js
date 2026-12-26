import crypto from "crypto";
import { createClient } from "@supabase/supabase-js";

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
      const token = getAdminTokenFromRequest(req);

      if (!verifyAdminToken(token)) {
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
          "submission_id, full_name, room, slot_code, image_file_name, approval_status, created_at, note, moderation_status, moderation_reason, note_flagged, image_moderation_status, image_moderation_reason, image_flagged"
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
