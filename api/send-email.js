import { adminNotificationHandler } from "../lib/admin-notification-handler.js";
// Admin-only explicit certificate resend. Automatic receipts use the backend helper.
export default adminNotificationHandler("approved");
