export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const V2_PREFIX_PATTERN = /^(Identity|Love|Creativity)-[FLR][0-9]+-R[0-9]+-C[0-9]+$/;
const V2_PATTERN = /^(Identity|Love|Creativity)-([FLR][1-9][0-9]*)-R([1-9][0-9]*)-C([1-9][0-9]*)$/;
const wallPrefixes = {
  "Front Wall": "F", "Left Wall": "L", "Right Wall": "R",
};
const wallOffsets = {
  "Front Wall": 0, "Left Wall": 40, "Right Wall": 80,
};

export function positionFromRecord(record) {
  if (!record || !["Identity","Love","Creativity"].includes(record.room)
      || !Object.hasOwn(wallPrefixes, record.wall)
      || !Number.isSafeInteger(record.row_number) || record.row_number <= 0
      || !Number.isSafeInteger(record.col_number) || record.col_number <= 0
      || typeof record.slot_code !== "string" || !record.slot_code) {
    throw new Error("Invalid certificate position");
  }
  if (V2_PREFIX_PATTERN.test(record.slot_code)) {
    const m = V2_PATTERN.exec(record.slot_code);
    if (!m || m[1] !== record.room || m[2] !== record.section
        || m[2][0] !== wallPrefixes[record.wall]
        || m[3] !== String(record.row_number) || m[4] !== String(record.col_number)) {
      throw new Error("Invalid Gallery V2 position");
    }
    return {
      layout: "v2", section: m[2], view: null,
      position: `R${record.row_number}-C${record.col_number}`,
    };
  }
  if (!Number.isSafeInteger(record.section_number) || record.section_number <= 0
      || !Number.isSafeInteger(record.view_number) || record.view_number <= 0
      || record.col_number > 10) {
    throw new Error("Invalid legacy position");
  }
  const position = (record.section_number - 1) * 600
    + (record.view_number - 1) * 120 + wallOffsets[record.wall]
    + (record.row_number - 1) * 10 + record.col_number;
  if (!Number.isSafeInteger(position) || position <= 0) throw new Error("Invalid legacy position");
  return { layout: "legacy", section: record.section_number, view: record.view_number, position: String(position) };
}

export async function loadDeliveryRecord(supabase, submissionId, expectedStatus, expectedVersion = undefined) {
  if (typeof submissionId !== "string" || !UUID_PATTERN.test(submissionId)
      || !["pending", "approved", "rejected"].includes(expectedStatus)) {
    throw new Error("Invalid delivery record request");
  }
  const { data, error } = await supabase.rpc("get_submission_delivery_record", {
    p_submission_id: submissionId,
    p_expected_status: expectedStatus,
  });
  if (error || !Array.isArray(data)) throw new Error("Delivery record lookup failed");
  if (data.length === 0) return null;
  if (data.length !== 1) throw new Error("Unexpected delivery record count");
  const record = data[0];
  if (!record || record.submission_id !== submissionId
      || record.approval_status !== expectedStatus
      || !Number.isInteger(record.review_version) || record.review_version < 0
      || typeof record.image_file_name !== "string" || !record.image_file_name.trim()
      || typeof record.full_name !== "string" || !record.full_name.trim()) {
    throw new Error("Invalid delivery record");
  }
  if (expectedVersion !== undefined && record.review_version !== expectedVersion) return null;
  return { ...record, coordinates: positionFromRecord(record) };
}
