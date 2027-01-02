import { adminNotificationHandler } from "../lib/admin-notification-handler.js";
// Admin-only explicit rejection-email resend.
export default adminNotificationHandler("rejected");
