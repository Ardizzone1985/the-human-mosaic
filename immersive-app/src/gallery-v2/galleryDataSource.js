import { supabase } from "../supabaseClient";
import {
  getLegacyIdentitySection,
  mapSlotsToGallery,
} from "./slotMapping";

const SLOTS_PER_SECTION = 600;

export async function loadIdentityGallerySection(sectionNumber) {
  const legacySource = getLegacyIdentitySection(sectionNumber);

  if (!legacySource) {
    return {
      type: "expansion",
      legacySource: null,
      slots: [],
    };
  }

  const { data, error } = await supabase
    .from("slots")
    .select(
  "slot_code, room, wall, section, row_number, col_number, status, submission_id"
)
    .eq("room", "Identity")
    .eq("wall", legacySource.wall)
    .eq("section", legacySource.section)
    .order("row_number", { ascending: true })
    .order("col_number", { ascending: true })
    .limit(SLOTS_PER_SECTION);

  if (error) {
    throw error;
  }

  const startIndex =
    (sectionNumber - 1) * SLOTS_PER_SECTION;

  return {
    type: "legacy",
    legacySource,
    slots: mapSlotsToGallery(
      data ?? [],
      startIndex
    ),
  };
}

export async function loadSubmissionById(submissionId) {
  if (!submissionId) {
    return null;
  }

  const { data, error } = await supabase
    .from("submissions")
    .select(
      "submission_id, slot_code, approval_status, image_url, image_file_name"
    )
    .eq("submission_id", submissionId)
    .maybeSingle();

  if (error) {
    throw error;
  }

  return data ?? null;
}

export function getSubmissionImageUrl(imageFileName) {
  if (!imageFileName) {
    return null;
  }

  const { data } = supabase.storage
    .from("images")
    .getPublicUrl(imageFileName);

  return data?.publicUrl ?? null;
}

export async function loadApprovedSubmissionsForSlots(slots) {
  const submissionIds = slots
    .filter((slot) => slot?.status === "submitted")
    .map((slot) => slot.submission_id)
    .filter(Boolean);

  if (submissionIds.length === 0) {
    return [];
  }

  const { data, error } = await supabase
    .from("submissions")
    .select(
      "submission_id, slot_code, approval_status, image_url, image_file_name"
    )
    .in("submission_id", submissionIds)
    .eq("approval_status", "approved");

  if (error) {
    throw error;
  }

  return data ?? [];
}
