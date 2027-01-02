import { createClient } from "@supabase/supabase-js";
import { sendSubmissionNotification } from "../lib/submission-notifications.js";

const ALLOWED_ORIGIN =
  "https://the-human-mosaic-immersive-app.vercel.app";

function setCorsHeaders(res) {
  res.setHeader(
    "Access-Control-Allow-Origin",
    ALLOWED_ORIGIN
  );

  res.setHeader(
    "Access-Control-Allow-Methods",
    "POST, OPTIONS"
  );

  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization"
  );

  res.setHeader("Vary", "Origin");
}

function cleanText(value, maximumLength = 500) {
  return String(value || "")
    .trim()
    .slice(0, maximumLength);
}

export default async function handler(req, res) {
  setCorsHeaders(res);
  res.setHeader("Cache-Control", "private, no-store");

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({
      error: "Method not allowed",
    });
  }

  if (process.env.VERCEL_ENV !== "production") {
    return res.status(503).json({ error: "Production endpoint only" });
  }

  if (req.headers?.origin !== ALLOWED_ORIGIN) {
    return res.status(403).json({ error: "Origin not allowed" });
  }

  try {
    const authorization =
      typeof req.headers.authorization === "string" ? req.headers.authorization : "";

    const accessToken =
      authorization.startsWith("Bearer ")
        ? authorization.slice(7)
        : "";

    if (!accessToken) {
      return res.status(401).json({
        error: "Authentication required",
      });
    }

    const supabaseAdmin = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY
    );

    const {
      data: { user },
      error: userError,
    } = await supabaseAdmin.auth.getUser(
      accessToken
    );

    if (userError || !user) {
      return res.status(401).json({
        error:
          "Invalid or expired authentication",
      });
    }

    const {
      submissionId,
      imageFileName,
      imageUrl,
      note,
    } = req.body || {};

    const safeSubmissionId = cleanText(
      submissionId,
      200
    );

    const safeImageFileName = cleanText(
      imageFileName,
      500
    );

    const safeImageUrl = cleanText(
      imageUrl,
      1500
    );

    const safeNote = cleanText(
      note,
      500
    );

    if (
      !safeSubmissionId ||
      !safeImageFileName
    ) {
      return res.status(400).json({
        error:
          "Missing required replacement data",
      });
    }

    const expectedFolder =
      `app/${user.id}`;

    if (
      !safeImageFileName.startsWith(
        `${expectedFolder}/`
      )
    ) {
      return res.status(403).json({
        error:
          "The uploaded image does not belong to the authenticated user",
      });
    }

    const fileNameOnly =
      safeImageFileName.split("/").pop();

    const {
      data: storedFiles,
      error: storageError,
    } = await supabaseAdmin.storage
      .from("images")
      .list(expectedFolder, {
        search: fileNameOnly,
        limit: 100,
      });

    if (storageError) {
      console.error(
        "Replacement storage verification error:",
        storageError
      );

      return res.status(500).json({
        error:
          "The replacement image could not be verified",
      });
    }

    const storageObject =
      Array.isArray(storedFiles)
        ? storedFiles.find(
            (file) =>
              file.name === fileNameOnly
          )
        : null;

    if (!storageObject) {
      return res.status(409).json({
        error:
          "The replacement image was not found",
      });
    }

    const supabaseUser = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_ANON_KEY,
  {
    global: {
      headers: {
        Authorization:
          `Bearer ${accessToken}`,
      },
    },
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  }
);

const { data, error } =
  await supabaseUser.rpc(
    "replace_my_rejected_app_submission",
    {
      p_submission_id:
        safeSubmissionId,
      p_image_file_name:
        safeImageFileName,
      p_image_url:
        safeImageUrl || null,
      p_note:
        safeNote || null,
    }
  );

if (error) {
  console.error(
    "Replace app submission RPC error:",
    error
  );

 /*
 * SECURITY HARDENING:
 * Never automatically delete a replacement image
 * after an RPC error.
 *
 * The file may already belong to an existing
 * submission or a concurrent successful request.
 *
 * Unreferenced files must be handled separately
 * through a controlled Storage cleanup process.
 */
console.warn(
  "Automatic replacement image cleanup skipped for data integrity."
);
  const message =
    error.message ||
    "The memory could not be replaced";

  const conflict =
    message.includes(
      "Only a rejected memory"
    ) ||
    message.includes(
      "does not belong"
    ) ||
    message.includes(
      "not linked"
    ) ||
    message.includes(
      "Payment has not been confirmed"
    ) ||
    message.includes(
      "Submission not found"
    );

  return res
    .status(conflict ? 409 : 500)
    .json({
      error: message,
    });
}

const result =
  Array.isArray(data) && data.length > 0
    ? data[0]
    : null;

if (!result?.submission_id) {
  throw new Error(
    "The replacement was saved but no confirmation was returned"
  );
}

/*
 * SECURITY HARDENING:
 * Never automatically delete the previous image
 * after a successful replacement.
 *
 * The file may still be referenced by another
 * submission or a concurrent request.
 *
 * Old images must be handled separately through
 * a controlled Storage cleanup process.
 */
const oldImageFileName =
  result.old_image_file_name;

if (
  oldImageFileName &&
  oldImageFileName !== safeImageFileName
) {
  console.info(
    "Previous image retained for controlled storage cleanup."
  );
}

// A committed replacement remains successful even if its receipt cannot be sent.
let notificationStatus = "ineligible";
try {
  if (result.submission_id === safeSubmissionId) {
    const notification = await sendSubmissionNotification({
      supabase: supabaseAdmin, submissionId: result.submission_id,
      kind: "replacement_submitted", expectedOwnerId: user.id,
      expectedImageFileName: safeImageFileName,
    });
    notificationStatus = notification.status;
  }
} catch {
  notificationStatus = "needs_review";
}

return res.status(200).json({
  success: true,
  submissionId:
    result.submission_id,
  slotCode:
    result.slot_code,
  slotStatus:
    result.slot_status,
  notificationStatus,
});
  } catch (error) {
    console.error(
      "REPLACE APP SUBMISSION ERROR:",
      error
    );

    return res.status(500).json({
      error:
        error.message ||
        "The memory could not be replaced",
    });
  }
}
