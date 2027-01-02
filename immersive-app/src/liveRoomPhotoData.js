// Same explicitly allowed public fields used by the app's PhotoModal
// participant-memory fetch. Never request email or other private fields.
const PUBLIC_PHOTO_FIELDS =
  "id, submission_id, room, wall, spot, slot_code, image_url, image_file_name, country, note, likes_count, views_count, comments_count, section_number, view_number, approval_status, section";

export async function readLiveRoomPhotos(client, room) {
  const { data, error } = await client.from("submissions")
    .select(PUBLIC_PHOTO_FIELDS)
    .eq("room", room)
    .eq("approval_status", "approved")
    .limit(50);
  if (error || !Array.isArray(data)) throw new Error("Unable to load public memories");
  return data.filter(item => item && item.room === room &&
    item.approval_status === "approved" &&
    typeof item.submission_id === "string" && item.submission_id &&
    typeof item.image_file_name === "string" && item.image_file_name);
}

export async function readCurrentLivePhoto(client, room, item) {
  if (!item || item.room !== room || typeof item.submission_id !== "string" ||
      !item.submission_id || !item.image_file_name || item.id == null) return null;
  const { data, error } = await client.from("submissions")
    .select(PUBLIC_PHOTO_FIELDS)
    .eq("room", room).eq("approval_status", "approved")
    .eq("submission_id", item.submission_id).maybeSingle();
  if (error) throw new Error("Unable to verify public memory");
  if (!data || data.id !== item.id || data.submission_id !== item.submission_id ||
      data.room !== room || data.approval_status !== "approved" ||
      data.image_file_name !== item.image_file_name ||
      data.slot_code !== item.slot_code) return null;
  return data;
}
