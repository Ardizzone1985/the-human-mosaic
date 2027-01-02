// Derive rendering and interaction from the SAME authoritative slot record.
// A stale RPC photo must never override a withdrawn, free or mismatched slot.
export function uniqueBySlotCode(rows) {
  const result = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row.slot_code !== "string" || !row.slot_code) continue;
    if (result.has(row.slot_code)) result.set(row.slot_code, null);
    else result.set(row.slot_code, row);
  }
  return result;
}

export function gallerySlotPresentation(slot, candidate, expectedSlotCode) {
  const current = slot && typeof expectedSlotCode === "string" &&
    expectedSlotCode && slot.slot_code === expectedSlotCode ? slot : null;
  const isMissing = !current;
  const submission =
    current?.status === "submitted" &&
    typeof current.submission_id === "string" &&
    current.submission_id.length > 0 &&
    candidate?.slot_code === expectedSlotCode &&
    candidate.submission_id === current.submission_id &&
    (candidate.approval_status === undefined || candidate.approval_status === "approved")
      ? candidate : null;

  // New purchases require an explicitly available, unlinked row.
  const isUnavailable = !current || current.status !== "available" ||
    current.submission_id !== null;
  const unavailableLabel = isMissing ? "NOT OPEN" :
    current.status === "reserved" ? "RESERVED" :
      current.status === "submitted" ? "BOOKED" : "UNAVAILABLE";

  return {submission,isMissing,isUnavailable,unavailableLabel};
}
