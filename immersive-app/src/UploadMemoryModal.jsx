import {
  useEffect,
  useRef,
  useState,
} from "react";
import { supabase } from "./supabaseClient.js";
import { getCheckoutApiUrl, isCheckoutAvailable, readCheckoutRedirect } from "./checkoutApi.js";
import StepChooseRoom from "./upload/StepChooseRoom.jsx";
import StepChooseWall from "./upload/StepChooseWall.jsx";
import StepChooseSpot from "./upload/StepChooseSpot.jsx";
import StepSecurePayment from "./upload/StepSecurePayment.jsx";
import StepUpload from "./upload/StepUpload.jsx";

const STEPS = [
  "Choose Room",
  "Choose Wall",
  "Choose Spot",
  "Secure Payment",
  "Upload",
];

const ROOMS = [
  {
    name: "Identity",
    icon: "🪞",
    color: "#d7b56d",
    description:
      "Share a memory connected to your identity, culture, roots or personal story.",
  },
  {
    name: "Love",
    icon: "❤️",
    color: "#ff9fbd",
    description:
      "Share a memory about family, friendship, affection, passions or meaningful bonds.",
  },
  {
    name: "Creativity",
    icon: "🎨",
    color: "#9fc3ff",
    description:
      "Share photography, art, drawings, concepts or other forms of human creativity.",
  },
];

const WALLS = [
  {
    name: "Front Wall",
    icon: "▤",
    description:
      "The main wall facing the entrance and the most immediate view inside the Room.",
  },
  {
    name: "Left Wall",
    icon: "◧",
    description:
      "A side perspective that becomes visible while exploring the Room.",
  },
  {
    name: "Right Wall",
    icon: "◨",
    description:
      "A complementary exhibition wall along the visitor's museum journey.",
  },
];

const WALL_SECTIONS = {
  "Front Wall": [
    "F1",
    "F2",
    "F3",
    "F4",
    "F5",
    "F6",
    "F7",
    "F8",
    "F9",
    "F10",
  ],
  "Left Wall": ["L1", "L2", "L3", "L4", "L5", "L6"],
  "Right Wall": ["R1", "R2", "R3", "R4", "R5", "R6"],
};

const HOLD_MINUTES = 35;

// CHECKOUT HELPERS
const CHECKOUT_STORAGE_KEY = "thm_app_checkout";
const CHECKOUT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readStoredCheckout() {
  const raw = sessionStorage.getItem(CHECKOUT_STORAGE_KEY);
  return raw ? JSON.parse(raw) : null;
}

function isCheckoutIdentity(state, userId) {
  return Boolean(state &&
    CHECKOUT_UUID.test(userId || "") &&
    state.userId === userId &&
    ["gallery", "wizard"].includes(state.checkoutFlow) &&
    CHECKOUT_UUID.test(state.reservationId || "") &&
    ["Identity", "Love", "Creativity"].includes(state.room) &&
    typeof state.wall === "string" && state.wall &&
    typeof state.section === "string" && state.section &&
    typeof state.slotCode === "string" && state.slotCode &&
    typeof state.spot === "string" && /^R\d+-C\d+$/.test(state.spot));
}

function sameCheckoutIdentity(a, b) {
  return Boolean(a && b && ["userId", "reservationId", "room", "wall",
    "section", "spot", "slotCode", "checkoutFlow"].every(key => a[key] === b[key]));
}

function isRecentCheckout(state, now = Date.now()) {
  return Boolean(state && (
    !Number.isSafeInteger(state.savedAt) || state.savedAt > now ||
    now - state.savedAt < HOLD_MINUTES * 60 * 1000 ||
    (Number.isSafeInteger(state.expiresAt) && state.expiresAt * 1000 > now)
  ));
}

function canReplaceCheckout(saved, attempt) {
  return !isRecentCheckout(saved) || sameCheckoutIdentity(saved, attempt);
}

function persistCheckout(attempt) {
  sessionStorage.setItem(CHECKOUT_STORAGE_KEY, JSON.stringify(attempt));
}

// Storage is a recovery hint only. Old, incomplete or other-account records
// cannot authorize a checkout, release, or payment confirmation.
function removeExactCheckout(attempt) {
  try {
    const saved = readStoredCheckout();
    if (sameCheckoutIdentity(saved, attempt)) {
      sessionStorage.removeItem(CHECKOUT_STORAGE_KEY);
    }
  } catch {
    // Cleanup failure cannot undo an already-confirmed server operation.
  }
}

function removeSubmittedCheckout(attempt, paidSlot, userId, slotCode) {
  if (isCheckoutIdentity(attempt, userId) && attempt.slotCode === slotCode) {
    removeExactCheckout(attempt);
    return;
  }
  // Old app builds stored paid recovery without a reservation UUID. Clear
  // only that exact legacy hint after an authoritative paid row was uploaded.
  if (!isPaidSlot(paidSlot) || paidSlot.slot_code !== slotCode) return;
  try {
    const saved = readStoredCheckout();
    if (saved && !saved.reservationId && !saved.checkoutId &&
        (!saved.userId || saved.userId === userId) &&
        saved.slotCode === slotCode && saved.room === paidSlot.room &&
        saved.wall === paidSlot.wall && saved.section === paidSlot.section &&
        saved.spot === paidSlot.spot) {
      sessionStorage.removeItem(CHECKOUT_STORAGE_KEY);
    }
  } catch {
    // Successful submission remains successful if local storage is unavailable.
  }
}

function checkoutFromReservation(rows, choice, userId, now = Date.now()) {
  const row = Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
  if (!row || !["reserved", "existing"].includes(row.reservation_status) ||
      row.status !== "reserved" || row.reserved_by !== userId ||
      !CHECKOUT_UUID.test(userId || "") ||
      !CHECKOUT_UUID.test(row.reservation_id || "") ||
      row.slot_code !== choice.slotCode || row.room !== choice.room ||
      row.wall !== choice.wall || row.section !== choice.section ||
      !Number.isSafeInteger(row.row_number) || row.row_number < 0 ||
      !Number.isSafeInteger(row.col_number) || row.col_number < 0 ||
      row.spot !== `R${row.row_number}-C${row.col_number}`) {
    throw new Error("Reservation identity mismatch");
  }
  return {
    userId, reservationId: row.reservation_id, room: row.room, wall: row.wall,
    section: row.section, spot: row.spot, slotCode: row.slot_code,
    checkoutFlow: "wizard", reservationStatus: row.reservation_status,
    checkoutAttempted: row.reservation_status === "existing", savedAt: now,
  };
}

function isPaidSlot(row) {
  return Boolean(row && row.status === "reserved" && row.payment_confirmed === true &&
    ["Identity", "Love", "Creativity"].includes(row.room) &&
    typeof row.wall === "string" && row.wall &&
    typeof row.section === "string" && row.section &&
    typeof row.slot_code === "string" && row.slot_code &&
    Number.isSafeInteger(row.row_number) && row.row_number >= 0 &&
    Number.isSafeInteger(row.col_number) && row.col_number >= 0 &&
    row.spot === `R${row.row_number}-C${row.col_number}`);
}

// END CHECKOUT HELPERS

function createSafeImageFileName(originalName) {
  const extension =
    originalName
      .split(".")
      .pop()
      ?.toLowerCase() || "jpg";

  const nameWithoutExtension =
    originalName
      .replace(/\.[^/.]+$/, "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-zA-Z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .toLowerCase() || "memory";

  return `${nameWithoutExtension}.${extension}`;
}

export default function UploadMemoryModal({
  open,
  onClose,
  paymentReturn,
  onPaymentReturnHandled,
  replacementMemory = null,
}) {
  const [currentStep, setCurrentStep] = useState(1);
  const [selectedRoom, setSelectedRoom] = useState(null);
  const [selectedWall, setSelectedWall] = useState(null);
  const [selectedSection, setSelectedSection] = useState(null);
  const [selectedSlotCode, setSelectedSlotCode] = useState(null);
  const [selectedSpot, setSelectedSpot] = useState(null);
  const [slots, setSlots] = useState([]);
  const [loadingSlots, setLoadingSlots] = useState(false);
  const [slotsError, setSlotsError] = useState("");
  const [reservedSlotCode, setReservedSlotCode] = useState(null);
const [isReservingSlot, setIsReservingSlot] = useState(false);
const [reservationError, setReservationError] = useState("");
  const [flowNotice, setFlowNotice] =
  useState("");
  const [selectedFile, setSelectedFile] = useState(null);
const [previewUrl, setPreviewUrl] = useState("");
const [memoryNote, setMemoryNote] = useState("");
const [uploadFormError, setUploadFormError] = useState("");
const [rightsConfirmed, setRightsConfirmed] = useState(false);
const [guidelinesConfirmed, setGuidelinesConfirmed] = useState(false);
  const [isStartingPayment, setIsStartingPayment] =
  useState(false);
  const [paymentError, setPaymentError] =
  useState("");

const [isVerifyingPayment, setIsVerifyingPayment] =
  useState(false);

const [paymentConfirmed, setPaymentConfirmed] =
  useState(false);

  const [isRecoveringPaidSlot, setIsRecoveringPaidSlot] =
  useState(false);

const [recoveredPaidSlot, setRecoveredPaidSlot] =
  useState(null);

  const [isSubmittingMemory, setIsSubmittingMemory] =
  useState(false);

const [submittedMemory, setSubmittedMemory] =
  useState(null);

  const isReplacement =
  Boolean(replacementMemory);

const paymentReturnHandledRef = useRef(false);
const checkoutAttemptRef = useRef(null);
const checkoutOperationRef = useRef(false);
const checkoutRecoveryBusyRef = useRef(false);
const checkoutRecoveryBlockedRef = useRef(false);
const checkoutVerificationRequiredRef = useRef(false);

  function restoreCheckoutState(checkoutState) {
    setSelectedRoom(checkoutState.room);
    setSelectedWall(checkoutState.wall);
    setSelectedSection(checkoutState.section);
    setSelectedSpot(checkoutState.spot);
    setSelectedSlotCode(checkoutState.slotCode);
    setReservedSlotCode(checkoutState.slotCode);
  }

  useEffect(() => {
    if (!open) {
      setCurrentStep(1);
      setSelectedRoom(null);
      setSelectedWall(null);
      setSelectedSection(null);
      setSelectedSlotCode(null);
      setSelectedSpot(null);
      setSlots([]);
      setSlotsError("");
      setReservedSlotCode(null);
setIsReservingSlot(false);
setReservationError("");
      setFlowNotice("");
      setSelectedFile(null);
setPreviewUrl("");
setMemoryNote("");
setUploadFormError("");
setRightsConfirmed(false);
setGuidelinesConfirmed(false);
      setIsStartingPayment(false);
setPaymentError("");
      setIsVerifyingPayment(false);
setPaymentConfirmed(false);
      setIsRecoveringPaidSlot(false);
setRecoveredPaidSlot(null);
      setIsSubmittingMemory(false);
setSubmittedMemory(null);
paymentReturnHandledRef.current = false;
checkoutAttemptRef.current = null;
checkoutOperationRef.current = false;
checkoutRecoveryBusyRef.current = false;
checkoutRecoveryBlockedRef.current = false;
checkoutVerificationRequiredRef.current = false;
      
    }
  }, [open]);

  useEffect(() => {
  if (!open || !replacementMemory) {
    return;
  }

  setCurrentStep(5);

  setSelectedRoom(replacementMemory.room);
  setSelectedWall(replacementMemory.wall);
  setSelectedSection(replacementMemory.section);
  setSelectedSpot(replacementMemory.spot);

  setSelectedSlotCode(
    replacementMemory.slot_code
  );

  setReservedSlotCode(
    replacementMemory.slot_code
  );

  setPaymentConfirmed(true);

  setFlowNotice(
    "Your existing position has been restored. You can now upload a replacement image without another payment."
  );
}, [open, replacementMemory]);

  useEffect(() => {
  return () => {
    if (previewUrl) {
      URL.revokeObjectURL(previewUrl);
    }
  };
}, [previewUrl]);

  // CHECKOUT RETURN EFFECT
  useEffect(() => {
    if (!open || isReplacement || !paymentReturn ||
        paymentReturnHandledRef.current) return;

    let cancelled = false;
    let retryTimer = null;
    checkoutRecoveryBusyRef.current = true;
    checkoutRecoveryBlockedRef.current = true;
    checkoutVerificationRequiredRef.current = paymentReturn.status === "success";
    setIsVerifyingPayment(true);
    setPaymentConfirmed(false);

    function finish() {
      if (cancelled) return;
      paymentReturnHandledRef.current = true;
      checkoutRecoveryBusyRef.current = false;
      setIsVerifyingPayment(false);
      onPaymentReturnHandled?.();
    }

    async function processReturn(attemptNumber = 1) {
      let message = "We could not confirm the payment status. Do not make a new payment; reopen the museum to recover your position.";
      try {
        const endpoint = getCheckoutApiUrl("verify");
        const saved = readStoredCheckout();
        const { data: { session } = {}, error } = await supabase.auth.getSession();
        if (cancelled) return;
        if (error || !session?.access_token || !CHECKOUT_UUID.test(session.user?.id || "")) {
          message = "Please sign in again to recover your checkout.";
          throw new Error("Authentication required");
        }
        if (!isCheckoutIdentity(saved, session.user.id) ||
            (paymentReturn.slotCode && paymentReturn.slotCode !== saved.slotCode) ||
            (paymentReturn.sessionId && saved.sessionId !== paymentReturn.sessionId)) {
          throw new Error("Return identity mismatch");
        }
        // A return URL is not proof of cancellation or successful payment.
        const attempt = { ...saved, checkoutAttempted: true,
          verifyOnly: saved.verifyOnly === true || paymentReturn.status === "success" };
        checkoutAttemptRef.current = attempt;
        checkoutVerificationRequiredRef.current = attempt.verifyOnly;
        try { persistCheckout(attempt); } catch { /* Read-only verification may continue. */ }
        restoreCheckoutState(attempt);
        setCurrentStep(4);
        if (paymentReturn.status === "cancelled") {
          setPaymentError("Checkout was interrupted. The position has not been released. Retry the same checkout only if you have not paid, or close and recover your payment.");
          finish();
          return;
        }
        if (paymentReturn.status !== "success" ||
            typeof saved.sessionId !== "string" ||
            !/^cs_live_[A-Za-z0-9]+$/.test(saved.sessionId) ||
            saved.sessionId !== paymentReturn.sessionId ||
            !CHECKOUT_UUID.test(saved.checkoutId || "")) {
          throw new Error("Invalid checkout return");
        }

        const response = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${session.access_token}`,
          },
          body: JSON.stringify({ session_id: saved.sessionId, slotCode: saved.slotCode }),
        });
        const result = await response.json().catch(() => ({}));
        if (cancelled) return;

        if (response.status === 202 && result.webhookPending === true &&
            result.paymentConfirmed === false && result.success === false) {
          if (attemptNumber >= 6) {
            message = "Final payment confirmation is still pending. Please wait and reopen the museum; do not make a new payment.";
            throw new Error("Confirmation pending");
          }
          retryTimer = window.setTimeout(() => processReturn(attemptNumber + 1), 2000);
          return;
        }

        if (response.status !== 200 || !response.ok ||
            result.success !== true || result.paymentConfirmed !== true ||
            result.sessionId !== saved.sessionId ||
            result.slot?.status !== "reserved" ||
            result.slot.slotCode !== saved.slotCode ||
            result.slot.room !== saved.room || result.slot.wall !== saved.wall ||
            result.slot.section !== saved.section ||
            !Number.isFinite(Date.parse(result.slot.paymentConfirmedAt))) {
          throw new Error("Payment verification mismatch");
        }

        const { data: paidRows, error: paidError } = await supabase.rpc("get_my_pending_paid_slots");
        if (cancelled) return;
        const paid = Array.isArray(paidRows) && paidRows.find(row =>
          isPaidSlot(row) && row.slot_code === saved.slotCode &&
          row.room === saved.room && row.wall === saved.wall && row.section === saved.section);
        if (paidError || !paid || paid.spot !== saved.spot) throw new Error("Paid slot mismatch");
        restoreCheckoutState({ ...saved, spot: paid.spot });
        setPaymentConfirmed(true);
        setCurrentStep(5);
        setPaymentError("");
        setReservationError("");
        finish();
      } catch {
        if (cancelled) return;
        setPaymentConfirmed(false);
        setCurrentStep(4);
        setPaymentError(message);
        // Keep the original recovery record; never release or clear it.
        finish();
      }
    }

    processReturn();
    return () => {
      cancelled = true;
      checkoutRecoveryBusyRef.current = false;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
  }, [open, paymentReturn, onPaymentReturnHandled, isReplacement]);

  // CHECKOUT RECOVERY EFFECT
  useEffect(() => {
    if (!open || isReplacement || paymentReturn ||
        paymentReturnHandledRef.current) return;

    let cancelled = false;
    checkoutRecoveryBusyRef.current = true;
    checkoutRecoveryBlockedRef.current = true;
    setIsRecoveringPaidSlot(true);
    async function recoverPendingPaidSlot() {
      try {
        // Also block the paid-upload recovery path in local/preview builds.
        if (!isCheckoutAvailable()) { checkoutRecoveryBlockedRef.current = false; return; }
        const { data: { session } = {}, error: authError } = await supabase.auth.getSession();
        if (cancelled) return;
        if (authError || !session?.access_token || !CHECKOUT_UUID.test(session.user?.id || "")) {
          throw new Error("Authentication required");
        }
        let saved = null;
        let storageReadable = true;
        try { saved = readStoredCheckout(); } catch { storageReadable = false; }

        const { data, error } = await supabase.rpc("get_my_pending_paid_slots");
        if (cancelled) return;
        if (error || !Array.isArray(data)) throw new Error("Recovery unavailable");
        // Scope is enforced by the authenticated DB RPC; the browser's
        // sessionStorage is never sufficient to confirm a payment.
        const paid = data.filter(isPaidSlot);
        const paidSlot = paid.find(row =>
          isCheckoutIdentity(saved, session.user.id) && row.slot_code === saved.slotCode
        ) || paid[0];
        if (paidSlot) {
          if (isCheckoutIdentity(saved, session.user.id) &&
              saved.slotCode === paidSlot.slot_code &&
              saved.room === paidSlot.room && saved.wall === paidSlot.wall &&
              saved.section === paidSlot.section && saved.spot === paidSlot.spot) {
            checkoutAttemptRef.current = { ...saved, checkoutAttempted: true };
          }
          setRecoveredPaidSlot(paidSlot);
          restoreCheckoutState({
            room: paidSlot.room, wall: paidSlot.wall, section: paidSlot.section,
            spot: paidSlot.spot, slotCode: paidSlot.slot_code,
          });
          setPaymentConfirmed(true);
          setCurrentStep(5);
          setFlowNotice("Welcome back. Your purchased position is waiting for the memory upload.");
          return;
        }
        if (storageReadable && isRecentCheckout(saved)) {
          if (!isCheckoutIdentity(saved, session.user.id)) {
            setReservationError("An existing checkout needs recovery. Please contact The Human Mosaic before starting another payment.");
            return;
          }
          // No paid slot yet. Reopen the exact existing attempt, rather
          // than reserve another position. A recovered attempt is never
          // eligible for automatic release.
          const attempt = { ...saved, checkoutAttempted: true };
          checkoutAttemptRef.current = attempt;
          checkoutVerificationRequiredRef.current = attempt.verifyOnly === true;
          restoreCheckoutState(attempt);
          setCurrentStep(4);
          setPaymentError(attempt.verifyOnly
            ? "Final payment verification is pending. Reopen the museum to recover your paid position; do not make another payment."
            : "A previous checkout is waiting for you. Continue only if you have not completed the payment.");
        } else if (!storageReadable) {
          setReservationError("Checkout recovery storage is unavailable. Please contact support before starting another payment.");
        } else {
          checkoutRecoveryBlockedRef.current = false;
        }
      } catch {
        if (!cancelled) setReservationError("Your previous purchases could not be checked. Close and reopen the upload window before starting a new payment.");
      } finally {
        if (!cancelled) {
          checkoutRecoveryBusyRef.current = false;
          setIsRecoveringPaidSlot(false);
        }
      }
    }

    recoverPendingPaidSlot();
    return () => {
      cancelled = true;
      checkoutRecoveryBusyRef.current = false;
    };
  }, [open, paymentReturn, isReplacement]);

  useEffect(() => {
    if (!open) return;

    function handleEscape(event) {
  if (event.key === "Escape") {
    handleRequestClose();
  }
}

    window.addEventListener("keydown", handleEscape);

    return () => {
      window.removeEventListener("keydown", handleEscape);
    };
 }, [
  open,
  onClose,
  reservedSlotCode,
  paymentConfirmed,
  isReservingSlot,
  isStartingPayment,
  isVerifyingPayment,
    isRecoveringPaidSlot,
    isSubmittingMemory,
]);

  useEffect(() => {
    async function loadSlots() {
      if (
        !open ||
        currentStep !== 3 ||
        !selectedRoom ||
        !selectedWall ||
        !selectedSection
      ) {
        return;
      }

      setLoadingSlots(true);
      setSlotsError("");
      setSlots([]);
      setSelectedSlotCode(null);
      setSelectedSpot(null);

      const { data, error } = await supabase
        .from("slots")
        .select(
          `
          id,
          room,
          wall,
          section,
          row_number,
          col_number,
          slot_code,
          status,
          reserved_at,
          payment_confirmed
          `
        )
        .eq("room", selectedRoom)
        .eq("wall", selectedWall)
        .eq("section", selectedSection)
        .order("row_number", { ascending: true })
        .order("col_number", { ascending: true })
        .limit(1000);

      setLoadingSlots(false);

      if (error) {
        console.error("Load upload slots error:", error);
        setSlotsError(
          "The available positions could not be loaded. Please try again."
        );
        return;
      }

      setSlots(Array.isArray(data) ? data : []);
    }

    loadSlots();
  }, [
    open,
    currentStep,
    selectedRoom,
    selectedWall,
    selectedSection,
  ]);

  if (!open) return null;

  const activeRoom = ROOMS.find(
    (room) => room.name === selectedRoom
  );

  const accentColor = activeRoom?.color || "#d7b56d";

  const availableSections =
    WALL_SECTIONS[selectedWall] || [];

  const availableSlotsCount = slots.filter((slot) =>
  isSlotAvailable(slot)
).length;

  const unavailableSlotsCount =
    slots.length - availableSlotsCount;

  const canContinue =
    currentStep === 1
      ? Boolean(selectedRoom)
      : currentStep === 2
      ? Boolean(selectedWall)
      : currentStep === 3
      ? Boolean(
          selectedSection &&
            selectedSlotCode &&
            selectedSpot
        )
      : false;

  function handleImageSelection(event) {
  const file = event.target.files?.[0];

  setUploadFormError("");

  if (!file) {
    return;
  }

  const allowedTypes = [
    "image/jpeg",
    "image/png",
    "image/webp",
  ];

  const maxSizeBytes = 8 * 1024 * 1024;

  if (!allowedTypes.includes(file.type)) {
    event.target.value = "";

    setSelectedFile(null);

    if (previewUrl) {
      URL.revokeObjectURL(previewUrl);
      setPreviewUrl("");
    }

    setUploadFormError(
      "Invalid file format. Please choose a JPG, PNG or WEBP image."
    );

    return;
  }

  if (file.size > maxSizeBytes) {
    event.target.value = "";

    setSelectedFile(null);

    if (previewUrl) {
      URL.revokeObjectURL(previewUrl);
      setPreviewUrl("");
    }

    setUploadFormError(
      "The selected image is too large. The maximum size is 8 MB."
    );

    return;
  }

  if (previewUrl) {
    URL.revokeObjectURL(previewUrl);
  }

  const nextPreviewUrl = URL.createObjectURL(file);

  setSelectedFile(file);
  setPreviewUrl(nextPreviewUrl);
}

 async function handleSubmitMemory() {
  setUploadFormError("");

  if (isSubmittingMemory) {
    return;
  }

  if (!selectedFile) {
    setUploadFormError(
      "Please choose an image before submitting your memory."
    );
    return;
  }

  if (
    !rightsConfirmed ||
    !guidelinesConfirmed
  ) {
    setUploadFormError(
      "Please confirm the required rights and project guidelines."
    );
    return;
  }

  if (
    !paymentConfirmed ||
    !selectedRoom ||
    !selectedWall ||
    !selectedSection ||
    !selectedSpot ||
    !reservedSlotCode
  ) {
    setUploadFormError(
      "Your paid position could not be verified. Please close and reopen the upload window."
    );
    return;
  }

  setIsSubmittingMemory(true);

  try {
    const {
      data: { session },
      error: sessionError,
    } = await supabase.auth.getSession();

    if (
      sessionError ||
      !session?.access_token ||
      !session?.user
    ) {
      throw new Error(
        "Your login session has expired. Please sign in again before submitting your memory."
      );
    }

    const userMetadata =
  session.user.user_metadata || {};

const {
  data: userProfile,
  error: userProfileError,
} = await supabase
  .from("user_profiles")
  .select("first_name, last_name, country")
  .eq("id", session.user.id)
  .maybeSingle();

if (userProfileError) {
  console.error(
    "Load user profile error:",
    userProfileError
  );

  throw new Error(
    "Your account information could not be loaded. Please try again."
  );
}

const firstName =
  String(
    userMetadata.first_name ||
      userProfile?.first_name ||
      ""
  ).trim();

const lastName =
  String(
    userMetadata.last_name ||
      userProfile?.last_name ||
      ""
  ).trim();

const fullName =
  `${firstName} ${lastName}`.trim();

const country =
  String(
    userMetadata.country ||
      userProfile?.country ||
      ""
  ).trim();

const email =
  String(session.user.email || "")
    .trim()
    .toLowerCase();

if (!fullName) {
  throw new Error(
    "Your first and last name could not be found. Please update your account information before submitting your memory."
  );
}

if (!email) {
  throw new Error(
    "Your account email could not be found. Please sign in again."
  );
}

if (!country) {
  throw new Error(
    "Your country could not be found. Please update your account information before submitting your memory."
  );
}

const submissionId = isReplacement
  ? replacementMemory.submission_id
  : crypto.randomUUID();

    const safeOriginalFileName =
      createSafeImageFileName(selectedFile.name);

    const storageFileName = isReplacement
  ? `${submissionId}-replacement-${Date.now()}-${safeOriginalFileName}`
  : `${submissionId}-${safeOriginalFileName}`;

    const storagePath =
      `app/${session.user.id}/${storageFileName}`;

    const { error: uploadError } =
  await supabase.storage
    .from("images")
    .upload(
      storagePath,
      selectedFile,
      {
        cacheControl: "3600",
        upsert: false,
        contentType: selectedFile.type,
      }
    );

if (uploadError) {
  throw new Error(
    uploadError.message ||
      "The image could not be uploaded."
  );
}

const {
  data: publicImageData,
} = supabase.storage
  .from("images")
  .getPublicUrl(storagePath);

const imageUrl =
  publicImageData?.publicUrl || "";

    const endpoint = isReplacement
  ? "https://www.thehumanmosaic.art/api/replace-app-submission"
  : "https://www.thehumanmosaic.art/api/create-app-submission";

const submissionResponse = await fetch(
  endpoint,
  {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization:
        `Bearer ${session.access_token}`,
    },
    body: JSON.stringify(
  isReplacement
    ? {
        submissionId,
        imageFileName: storagePath,
        imageUrl,
        note: memoryNote.trim(),
      }
    : {
        slotCode: reservedSlotCode,
        submissionId,
        fullName,
        email,
        country,
        note: memoryNote.trim(),
        imageFileName: storagePath,
        imageUrl,
        room: selectedRoom,
        wall: selectedWall,
        section: selectedSection,
        spot: selectedSpot,
      }
),
  }
);

const submissionResult =
  await submissionResponse
    .json()
    .catch(() => ({}));

if (!submissionResponse.ok) {
  throw new Error(
    submissionResult.error ||
      "Your memory could not be submitted."
  );
}

if (
  submissionResult.success !== true ||
  !submissionResult.submissionId
) {
  throw new Error(
    "The memory was submitted, but no valid confirmation was returned."
  );
}

    /*
 * L'email dedicata viene inviata soltanto dopo la conferma
 * definitiva del backend replacement.
 *
 * Un eventuale errore email non deve trasformare un replacement
 * già completato in un falso errore di submission.
 */
if (isReplacement) {
  try {
    const emailResponse = await fetch(
      "https://www.thehumanmosaic.art/api/send-email",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          type: "replacement_submitted",
          submissionId:
            submissionResult.submissionId,
          fullName,
          email,
          country,
          room: selectedRoom,
          wall: selectedWall,
          section: selectedSection,
          spot: selectedSpot,
        }),
      }
    );

    const emailResult = await emailResponse
      .json()
      .catch(() => ({}));

    if (!emailResponse.ok) {
      console.error(
        "Replacement confirmation email error:",
        emailResult
      );
}
      
    
  } catch (emailError) {
    console.error(
      "Replacement confirmation email request error:",
      emailError
    );
  }
}

    // Keep an unrelated checkout when finishing a recovered purchase or
    // replacing a rejected memory. Only the exact submitted attempt is cleared.
    if (!isReplacement && submissionResult.submissionId === submissionId) {
      removeSubmittedCheckout(
        checkoutAttemptRef.current, recoveredPaidSlot, session.user.id, reservedSlotCode
      );
    }
    checkoutAttemptRef.current = null;

setSubmittedMemory({
  submissionId:
    submissionResult.submissionId,
  slotCode:
    submissionResult.slotCode ||
    reservedSlotCode,
  slotStatus:
    submissionResult.slotStatus || "submitted",
  room: selectedRoom,
  wall: selectedWall,
  section: selectedSection,
  spot: selectedSpot,
  fullName,
  email,
  country,
  imageUrl,
});

setPaymentConfirmed(false);
setReservedSlotCode(null);
setRecoveredPaidSlot(null);

setFlowNotice("");
setReservationError("");
setPaymentError("");
setUploadFormError("");
    
  } catch (error) {
    console.error(
  "Submit memory error:",
  error
);

    setUploadFormError(
  error.message ||
    "Your memory could not be submitted. Please try again."
);
  } finally {
    setIsSubmittingMemory(false);
  }
}

  // CHECKOUT ACTIONS
  async function handleStartPayment() {
    if (checkoutOperationRef.current || checkoutRecoveryBusyRef.current ||
        isStartingPayment || isVerifyingPayment || paymentConfirmed || isReplacement) return;

    if (checkoutVerificationRequiredRef.current || checkoutAttemptRef.current?.verifyOnly) {
      setPaymentError("Final payment verification is pending. Reopen the museum to recover your payment; do not make another payment.");
      return;
    }
    checkoutOperationRef.current = true;
    setIsStartingPayment(true);
    setPaymentError("");
    let redirecting = false;
    let message = "Unable to open secure checkout. Retry this same position only if you have not made a payment.";

    try {
      const endpoint = getCheckoutApiUrl("create");
      const { data: { session } = {}, error } = await supabase.auth.getSession();
      if (error || !session?.access_token || !CHECKOUT_UUID.test(session.user?.id || "")) {
        message = "Please sign in again before continuing.";
        throw new Error("Authentication required");
      }
      const attempt = checkoutAttemptRef.current;
      if (!isCheckoutIdentity(attempt, session.user.id) ||
          attempt.slotCode !== reservedSlotCode ||
          attempt.room !== selectedRoom || attempt.wall !== selectedWall ||
          attempt.section !== selectedSection || attempt.spot !== selectedSpot ||
          !canReplaceCheckout(readStoredCheckout(), attempt)) {
        throw new Error("Reservation identity missing or inconsistent");
      }

      // Never create a new reservation or change its flow when retrying.
      const attempted = { ...attempt, checkoutAttempted: true };
      persistCheckout(attempted);
      checkoutAttemptRef.current = attempted;
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          room: attempted.room, wall: attempted.wall, section: attempted.section,
          spot: attempted.spot, slotCode: attempted.slotCode,
          reservationId: attempted.reservationId, checkoutFlow: attempted.checkoutFlow,
        }),
      });
      if (!response.ok) throw new Error("Checkout not confirmed");
      const result = await response.json();
      const redirect = readCheckoutRedirect(result);
      if (result.reservationId !== attempted.reservationId ||
          result.checkoutFlow !== attempted.checkoutFlow ||
          !CHECKOUT_UUID.test(result.checkoutId || "") ||
          (attempted.checkoutId && attempted.checkoutId !== result.checkoutId) ||
          (attempted.sessionId && attempted.sessionId !== redirect.sessionId)) {
        throw new Error("Checkout response mismatch");
      }
      const complete = { ...attempted, checkoutId: result.checkoutId,
        sessionId: redirect.sessionId, expiresAt: redirect.expiresAt };
      persistCheckout(complete);
      checkoutAttemptRef.current = complete;
      window.location.assign(redirect.url);
      redirecting = true;
    } catch {
      setPaymentError(isCheckoutAvailable() ? message :
        "Secure checkout is unavailable in this environment. Please use the official museum.");
    } finally {
      if (!redirecting) {
        checkoutOperationRef.current = false;
        setIsStartingPayment(false);
      }
    }
  }

  // This helper is called only under checkoutOperationRef's lock.
  async function releaseReservedSlot(slotCode = reservedSlotCode) {
    if (!slotCode) return true;
    const attempt = checkoutAttemptRef.current;
    if (!attempt || attempt.slotCode !== slotCode ||
        attempt.reservationStatus !== "reserved" || attempt.checkoutAttempted ||
        !CHECKOUT_UUID.test(attempt.reservationId || "") || paymentConfirmed) return false;
    try {
      getCheckoutApiUrl("create");
      const { data: { session } = {}, error: authError } = await supabase.auth.getSession();
      if (authError || !session?.access_token || !isCheckoutIdentity(attempt, session.user?.id)) return false;
      const { data, error } = await supabase.rpc("release_unregistered_checkout_slot", {
        p_slot_code: attempt.slotCode, p_reservation_id: attempt.reservationId,
      });
      if (error || data !== true) return false;
      removeExactCheckout(attempt);
      checkoutAttemptRef.current = null;
      setReservedSlotCode(null);
      return true;
    } catch {
      return false;
    }
  }

  function checkoutInteractionBusy() {
    return checkoutOperationRef.current || checkoutRecoveryBusyRef.current ||
      isReservingSlot || isStartingPayment || isVerifyingPayment ||
      isRecoveringPaidSlot || isSubmittingMemory;
  }

  async function handleRequestClose() {
    if (checkoutInteractionBusy()) return;
    checkoutOperationRef.current = true;
    setReservationError("");
    try {
      const attempt = checkoutAttemptRef.current;
      if (reservedSlotCode && !paymentConfirmed && attempt &&
          attempt.reservationStatus === "reserved" && !attempt.checkoutAttempted) {
        if (!reservedSlotCode || !await releaseReservedSlot(reservedSlotCode)) {
          // A concurrent checkout may now own this reservation. Preserve
          // the recorded identity and close without claiming it was freed.
          setReservationError("The position could not be safely released. It will remain available for recovery.");
        }
      }
      // A sent or uncertain checkout must survive closing the wizard.
      onClose?.();
    } finally {
      checkoutOperationRef.current = false;
    }
  }

  async function handleContinue() {
    if (!canContinue || checkoutInteractionBusy() || checkoutRecoveryBlockedRef.current) return;
    setFlowNotice("");
    setReservationError("");
    if (currentStep === 1) { setCurrentStep(2); return; }
    if (currentStep === 2) {
      setSelectedSection(WALL_SECTIONS[selectedWall]?.[0] || null);
      setSelectedSlotCode(null);
      setSelectedSpot(null);
      setCurrentStep(3);
      return;
    }
    if (currentStep !== 3 || isReplacement || paymentConfirmed) return;

    checkoutOperationRef.current = true;
    setIsReservingSlot(true);
    let message = "Your position could not be safely reserved. Please try again.";
    try {
      getCheckoutApiUrl("create");
      const { data: { session } = {}, error: authError } = await supabase.auth.getSession();
      if (authError || !session?.access_token || !CHECKOUT_UUID.test(session.user?.id || "")) {
        message = "Please sign in again before reserving your position.";
        throw new Error("Authentication required");
      }
      const saved = readStoredCheckout();
      if (isRecentCheckout(saved)) {
        if (isCheckoutIdentity(saved, session.user.id) &&
            saved.slotCode === selectedSlotCode && saved.room === selectedRoom &&
            saved.wall === selectedWall && saved.section === selectedSection) {
          // Retry the stored reservation without touching its lifetime.
          const attempt = { ...saved, checkoutAttempted: true };
          checkoutAttemptRef.current = attempt;
          restoreCheckoutState(attempt);
          setCurrentStep(4);
          return;
        }
        message = "Another checkout is waiting for recovery. Complete it before choosing a new position.";
        throw new Error("Active recovery");
      }
      const { data, error } = await supabase.rpc("reserve_checkout_slot", {
        p_slot_code: selectedSlotCode,
      });
      if (error) throw new Error("Reservation unavailable");
      const attempt = checkoutFromReservation(data, {
        slotCode: selectedSlotCode, room: selectedRoom,
        wall: selectedWall, section: selectedSection,
      }, session.user.id);
      checkoutAttemptRef.current = attempt;
      restoreCheckoutState(attempt);
      setCurrentStep(4);
      // A failed storage write does not allow an untracked payment. Keep
      // the exact identity in memory so the unregistered slot can be released.
      persistCheckout(attempt);
    } catch {
      setReservationError(isCheckoutAvailable() ? message :
        "Secure checkout is unavailable in this environment. Please use the official museum.");
    } finally {
      checkoutOperationRef.current = false;
      setIsReservingSlot(false);
    }
  }

  async function handleBack() {
    if (checkoutInteractionBusy()) return;
    setFlowNotice("");
    setReservationError("");
    if (currentStep === 2) { setCurrentStep(1); return; }
    if (currentStep === 3) {
      setSelectedSlotCode(null);
      setSelectedSpot(null);
      setCurrentStep(2);
      return;
    }
    if (currentStep === 5) {
      if (paymentConfirmed) {
        setUploadFormError("Your payment is already confirmed. Complete the memory upload to continue.");
        return;
      }
      setPaymentError("");
      setCurrentStep(4);
      return;
    }
    if (currentStep !== 4) return;
    if (paymentConfirmed) { setCurrentStep(5); return; }
    checkoutOperationRef.current = true;
    try {
      if (!await releaseReservedSlot(reservedSlotCode)) {
        setReservationError("The position has an existing or uncertain checkout. Close and recover it instead of choosing another position.");
        return;
      }
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      setSelectedFile(null);
      setPreviewUrl("");
      setMemoryNote("");
      setUploadFormError("");
      setRightsConfirmed(false);
      setGuidelinesConfirmed(false);
      setPaymentError("");
      setCurrentStep(3);
    } finally {
      checkoutOperationRef.current = false;
    }
  }

  // END CHECKOUT ACTIONS

  function selectRoom(roomName) {
    setFlowNotice("");
    setSelectedRoom(roomName);
    setSelectedWall(null);
    setSelectedSection(null);
    setSelectedSlotCode(null);
    setSelectedSpot(null);
  }

  function selectWall(wallName) {
    setFlowNotice("");
    setSelectedWall(wallName);
    setSelectedSection(null);
    setSelectedSlotCode(null);
    setSelectedSpot(null);
  }

  function selectSection(sectionName) {
    setFlowNotice("");
    setSelectedSection(sectionName);
    setSelectedSlotCode(null);
    setSelectedSpot(null);
  }

  return (
    <div
      style={overlay}
      role="dialog"
      aria-modal="true"
      aria-labelledby="upload-memory-title"
      onMouseDown={(event) => {
  if (event.target === event.currentTarget) {
    handleRequestClose();
  }
}}
    >
      <div style={panel}>
        <button
          type="button"
          onClick={handleRequestClose}
          disabled={
  isReservingSlot ||
  isStartingPayment ||
  isVerifyingPayment ||
            isRecoveringPaidSlot ||
            isSubmittingMemory
}
          style={closeButton}
          aria-label="Close Upload Memory"
        >
          ×
        </button>

        <header style={header}>
          <div style={eyebrow}>THE HUMAN MOSAIC</div>

          <h1 id="upload-memory-title" style={title}>
            Create Your Legacy
          </h1>

          <p style={subtitle}>
            Choose where your memory will become part of the
            permanent global artwork.
          </p>
        </header>

        <ProgressWizard
          currentStep={currentStep}
          accentColor={accentColor}
        />

        {isRecoveringPaidSlot && (
  <div style={recoveryLoadingBox}>
    Checking for a purchased position waiting for upload...
  </div>
)}

        {flowNotice && (
  <div style={flowNoticeBox}>
    <span style={flowNoticeIcon}>✓</span>

    <div style={flowNoticeText}>
      <strong>
  {isReplacement
    ? "Replacement available"
    : recoveredPaidSlot
    ? "Purchased position recovered"
    : "Payment cancelled safely"}
</strong>
      <span>{flowNotice}</span>
    </div>
  </div>
)}

        {currentStep === 1 && (
  <StepChooseRoom
    rooms={ROOMS}
    selectedRoom={selectedRoom}
    onSelectRoom={selectRoom}
  />
)}

        {currentStep === 2 && (
  <StepChooseWall
    room={selectedRoom}
    walls={WALLS}
    selectedWall={selectedWall}
    onSelectWall={selectWall}
  />
)}

        {currentStep === 3 && (
  <StepChooseSpot
    room={selectedRoom}
    wall={selectedWall}
    sections={availableSections}
    selectedSection={selectedSection}
    onSelectSection={selectSection}
    slots={slots}
    loadingSlots={loadingSlots}
    slotsError={slotsError}
    availableSlotsCount={availableSlotsCount}
    unavailableSlotsCount={unavailableSlotsCount}
    selectedSlotCode={selectedSlotCode}
    accentColor={accentColor}
    isSlotAvailable={isSlotAvailable}
    onSelectSlot={({ slotCode, visibleSpot }) => {
      setSelectedSlotCode(slotCode);
      setSelectedSpot(visibleSpot);
    }}
  />
)}

        {currentStep === 4 && (
  <StepSecurePayment
    room={selectedRoom}
    wall={selectedWall}
    section={selectedSection}
    spot={selectedSpot}
    reservedSlotCode={reservedSlotCode}
    accentColor={accentColor}
    isStartingPayment={isStartingPayment || isVerifyingPayment || isRecoveringPaidSlot}
    paymentError={paymentError}
    onStartPayment={handleStartPayment}
  />
)}

{currentStep === 5 && (
  submittedMemory ? (
    <section
      style={{
        marginTop: "28px",
        padding: "34px 26px",
        borderRadius: "24px",
        border: `1px solid ${accentColor}`,
        background:
          "linear-gradient(180deg, rgba(25,25,25,0.96), rgba(10,10,10,0.98))",
        textAlign: "center",
        boxShadow:
          "0 24px 70px rgba(0,0,0,0.36)",
      }}
    >
      <div
        style={{
          width: "66px",
          height: "66px",
          margin: "0 auto 18px",
          borderRadius: "50%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: accentColor,
          color: "#111",
          fontSize: "34px",
          fontWeight: 900,
        }}
      >
        ✓
      </div>

      <div
        style={{
          color: accentColor,
          fontSize: "12px",
          fontWeight: 800,
          letterSpacing: "0.18em",
          marginBottom: "10px",
        }}
      >
        SUBMISSION RECEIVED
      </div>

      <h2
        style={{
          margin: "0 0 12px",
          color: "#fff",
          fontSize: "clamp(25px, 4vw, 38px)",
        }}
      >
        Your memory is now part of the journey
      </h2>

      <p
        style={{
          maxWidth: "650px",
          margin: "0 auto",
          color: "#d8d0c5",
          lineHeight: 1.65,
          fontSize: "15px",
        }}
      >
        Thank you for contributing to The Human Mosaic.
        Your image has been received successfully and is
        now waiting for human review.
      </p>

      <div
        style={{
          maxWidth: "610px",
          margin: "26px auto 0",
          padding: "18px",
          borderRadius: "18px",
          background: "rgba(255,255,255,0.045)",
          border:
            "1px solid rgba(255,255,255,0.10)",
          display: "grid",
          gap: "12px",
          textAlign: "left",
        }}
      >
        <div>
          <strong style={{ color: "#fff" }}>
            Submission ID
          </strong>

          <div
            style={{
              marginTop: "4px",
              color: "#cfc6ba",
              fontSize: "13px",
              wordBreak: "break-word",
            }}
          >
            {submittedMemory.submissionId}
          </div>
        </div>

        <div>
          <strong style={{ color: "#fff" }}>
            Position
          </strong>

          <div
            style={{
              marginTop: "4px",
              color: "#cfc6ba",
              fontSize: "14px",
            }}
          >
            {submittedMemory.room} ·{" "}
            {submittedMemory.wall} ·{" "}
            {submittedMemory.section} ·{" "}
            {submittedMemory.spot}
          </div>
        </div>

        <div>
          <strong style={{ color: "#fff" }}>
            Current status
          </strong>

          <div
            style={{
              marginTop: "4px",
              color: accentColor,
              fontSize: "14px",
              fontWeight: 800,
              textTransform: "uppercase",
              letterSpacing: "0.08em",
            }}
          >
            Waiting for review
          </div>
        </div>
      </div>

      <p
        style={{
          maxWidth: "610px",
          margin: "22px auto 0",
          color: "#a9a096",
          fontSize: "13px",
          lineHeight: 1.6,
        }}
      >
        You will receive an email after the review.
        If your memory is approved, your official
        certificate will be issued through the project’s
        approval process.
      </p>

      <button
        type="button"
        onClick={handleRequestClose}
        style={{
          marginTop: "26px",
          padding: "14px 28px",
          border: "none",
          borderRadius: "999px",
          background: accentColor,
          color: "#111",
          fontSize: "15px",
          fontWeight: 800,
          cursor: "pointer",
        }}
      >
        Return to the Museum
      </button>
    </section>
  ) : (
    <StepUpload
      room={selectedRoom}
      wall={selectedWall}
      section={selectedSection}
      spot={selectedSpot}
      reservedSlotCode={reservedSlotCode}
      accentColor={accentColor}
      selectedFile={selectedFile}
      previewUrl={previewUrl}
      memoryNote={memoryNote}
      uploadFormError={uploadFormError}
      rightsConfirmed={rightsConfirmed}
      guidelinesConfirmed={guidelinesConfirmed}
      isSubmitting={isSubmittingMemory}
      onImageSelection={handleImageSelection}
      onMemoryNoteChange={setMemoryNote}
      onRightsConfirmedChange={setRightsConfirmed}
      onGuidelinesConfirmedChange={
        setGuidelinesConfirmed
      }
      onSubmit={handleSubmitMemory}
    />
  )
)}

        {reservationError && (
  <div style={reservationErrorBox}>
    <strong>Reservation not completed</strong>

    <span>{reservationError}</span>
  </div>
)}

        <section style={summaryCard}>
          <div style={selectionSummary}>
            <SummaryItem
              label="ROOM"
              value={selectedRoom}
            />

            <SummaryItem
              label="WALL"
              value={selectedWall}
            />

            {currentStep >= 3 && (
              <>
                <SummaryItem
                  label="SECTION"
                  value={selectedSection}
                />

                <SummaryItem
                  label="SPOT"
                  value={selectedSpot}
                />
              </>
            )}
          </div>

          <div style={navigationActions}>
            {currentStep > 1 && !submittedMemory && (
              <button
                type="button"
                style={backButton}
                onClick={handleBack}
              >
                ← Back
              </button>
            )}

            {currentStep < 4 && (
  <button
    type="button"
    disabled={!canContinue || isReservingSlot || isRecoveringPaidSlot || isVerifyingPayment}
    style={{
      ...continueButton,
      opacity:
        canContinue && !isReservingSlot ? 1 : 0.42,
      cursor:
        canContinue && !isReservingSlot
          ? "pointer"
          : "not-allowed",
      background: accentColor,
    }}
    onClick={handleContinue}
  >
    {isReservingSlot
      ? "Reserving..."
      : "Continue →"}
  </button>
)}
          </div>
        </section>

        <p style={testNote}>
  {submittedMemory
    ? "Submission completed successfully. You may now return to the museum."
    : currentStep === 4
    ? "Your position remains reserved while you prepare the secure payment."
    : currentStep === 5
    ? "Payment confirmed. Complete your memory submission for review."
    : "Your selected position will be securely reserved before payment."}
</p>
      </div>
    </div>
  );
}

function ProgressWizard({
  currentStep,
  accentColor,
}) {
  return (
    <div style={progressArea}>
      <div style={progressTrack}>
        {STEPS.map((step, index) => {
          const stepNumber = index + 1;
          const completed =
            stepNumber < currentStep;
          const active =
            stepNumber === currentStep;
          const reached =
            stepNumber <= currentStep;

          return (
            <div key={step} style={progressItem}>
              <div style={progressTopRow}>
                <div
                  style={{
                    ...progressDot,
                    borderColor: reached
                      ? accentColor
                      : "rgba(255,255,255,0.16)",
                    background:
                      completed || active
                        ? accentColor
                        : "#0b0b0b",
                    color:
                      completed || active
                        ? "#111"
                        : "#746b60",
                  }}
                >
                  {completed ? "✓" : stepNumber}
                </div>

                {index < STEPS.length - 1 && (
                  <div
                    style={{
                      ...progressLine,
                      background:
                        stepNumber <
                        currentStep
                          ? accentColor
                          : "rgba(255,255,255,0.12)",
                    }}
                  />
                )}
              </div>

              <div
                style={{
                  ...progressLabel,
                  color: active
                    ? accentColor
                    : reached
                    ? "#d8cdbd"
                    : "#71695f",
                }}
              >
                {step}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function SummaryItem({ label, value }) {
  return (
    <div>
      <div style={summaryLabel}>{label}</div>

      <div style={summaryValue}>
        {value || "Not selected"}
      </div>
    </div>
  );
}

function isSlotAvailable(slot) {
  if (!slot) return false;

  if (slot.payment_confirmed === true) {
    return false;
  }

  if (slot.status === "available") {
    return true;
  }

  if (
    slot.status === "reserved" &&
    slot.reserved_at
  ) {
    const reservedTime = new Date(
      slot.reserved_at
    ).getTime();

    if (Number.isNaN(reservedTime)) {
      return false;
    }

    const elapsed =
      Date.now() - reservedTime;

    return (
      elapsed >
      HOLD_MINUTES * 60 * 1000
    );
  }

  return false;
}

const overlay = {
  position: "fixed",
  inset: 0,
  zIndex: 4700000,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: "20px",
  boxSizing: "border-box",
  background: "rgba(0,0,0,0.8)",
  backdropFilter: "blur(14px)",
};

const panel = {
  position: "relative",
  width: "min(1040px, 96vw)",
  maxHeight: "92vh",
  overflowY: "auto",
  padding: "38px",
  boxSizing: "border-box",
  borderRadius: "30px",
  border: "1px solid rgba(215,181,109,0.5)",
  background:
    "linear-gradient(155deg, rgba(28,19,10,0.99), rgba(7,7,7,0.99) 50%)",
  boxShadow: "0 40px 130px rgba(0,0,0,0.85)",
  color: "#ffffff",
  fontFamily: "Arial, sans-serif",
};

const closeButton = {
  position: "absolute",
  top: "18px",
  right: "20px",
  width: "42px",
  height: "42px",
  borderRadius: "999px",
  border: "1px solid rgba(215,181,109,0.4)",
  background: "rgba(255,255,255,0.06)",
  color: "#f2c879",
  cursor: "pointer",
  fontSize: "28px",
  lineHeight: 1,
};

const header = {
  padding: "8px 42px 24px",
  textAlign: "center",
};

const eyebrow = {
  color: "#d7b56d",
  fontSize: "12px",
  fontWeight: 900,
  letterSpacing: "0.24em",
};

const title = {
  margin: "12px 0 10px",
  color: "#ffffff",
  fontSize: "clamp(34px, 6vw, 54px)",
  lineHeight: 1.05,
};

const subtitle = {
  maxWidth: "620px",
  margin: "0 auto",
  color: "#cfc5b5",
  fontSize: "15px",
  lineHeight: 1.65,
};

const progressArea = {
  margin: "4px 0 30px",
  padding: "20px 18px 16px",
  borderRadius: "22px",
  border: "1px solid rgba(215,181,109,0.2)",
  background: "rgba(255,255,255,0.025)",
};

const progressTrack = {
  display: "grid",
  gridTemplateColumns: "repeat(5, 1fr)",
  alignItems: "start",
};

const progressItem = {
  minWidth: 0,
};

const progressTopRow = {
  display: "flex",
  alignItems: "center",
};

const progressDot = {
  width: "30px",
  height: "30px",
  flexShrink: 0,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  borderRadius: "50%",
  border: "1px solid",
  fontSize: "11px",
  fontWeight: 900,
  transition: "all 200ms ease",
};

const progressLine = {
  width: "100%",
  height: "2px",
  transition: "background 200ms ease",
};

const progressLabel = {
  marginTop: "9px",
  paddingRight: "8px",
  fontSize: "10px",
  fontWeight: 900,
  letterSpacing: "0.08em",
  textTransform: "uppercase",
};

const section = {
  marginTop: "6px",
};

const sectionEyebrow = {
  color: "#d7b56d",
  fontSize: "11px",
  fontWeight: 900,
  letterSpacing: "0.18em",
};

const sectionTitle = {
  margin: "6px 0 8px",
  color: "#ffffff",
  fontSize: "26px",
};

const sectionDescription = {
  margin: "0 0 18px",
  color: "#a99e8f",
  fontSize: "14px",
  lineHeight: 1.6,
};

const cardGrid = {
  display: "grid",
  gridTemplateColumns:
    "repeat(auto-fit, minmax(210px, 1fr))",
  gap: "14px",
};

const selectionCard = {
  minHeight: "270px",
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  padding: "25px 20px",
  borderRadius: "22px",
  border: "1px solid",
  background:
    "linear-gradient(155deg, rgba(255,255,255,0.065), rgba(255,255,255,0.025))",
  color: "#ffffff",
  cursor: "pointer",
  font: "inherit",
  textAlign: "center",
  transition:
    "transform 180ms ease, border-color 180ms ease, box-shadow 180ms ease",
};

const cardIcon = {
  fontSize: "38px",
};

const wallIcon = {
  fontSize: "46px",
  fontWeight: 900,
  lineHeight: 1,
};

const cardName = {
  marginTop: "14px",
  fontSize: "23px",
  fontWeight: 900,
};

const cardDescription = {
  minHeight: "72px",
  marginTop: "12px",
  color: "#bdb2a2",
  fontSize: "13px",
  lineHeight: 1.55,
};

const selectionBadge = {
  marginTop: "18px",
  padding: "7px 11px",
  borderRadius: "999px",
  border: "1px solid",
  fontSize: "9px",
  fontWeight: 900,
  letterSpacing: "0.12em",
};

const sectionTabs = {
  display: "flex",
  flexWrap: "wrap",
  gap: "9px",
  marginBottom: "18px",
};

const sectionTab = {
  minWidth: "54px",
  padding: "10px 13px",
  borderRadius: "999px",
  border: "1px solid",
  cursor: "pointer",
  fontSize: "12px",
  fontWeight: 900,
  transition:
    "background 160ms ease, color 160ms ease",
};

const slotPanel = {
  padding: "20px",
  borderRadius: "22px",
  border: "1px solid rgba(215,181,109,0.24)",
  background: "rgba(255,255,255,0.025)",
};

const slotPanelHeader = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  flexWrap: "wrap",
  gap: "14px",
  marginBottom: "18px",
};

const slotPanelEyebrow = {
  color: "#958a7b",
  fontSize: "10px",
  fontWeight: 900,
  letterSpacing: "0.14em",
};

const slotPanelTitle = {
  marginTop: "6px",
  color: "#ffffff",
  fontSize: "18px",
  fontWeight: 900,
};

const slotCountBadge = {
  padding: "8px 12px",
  borderRadius: "999px",
  border: "1px solid rgba(215,181,109,0.24)",
  background: "rgba(215,181,109,0.07)",
  color: "#cfc3b2",
  fontSize: "11px",
  fontWeight: 800,
};

const slotGridScroller = {
  width: "100%",
  overflowX: "auto",
  padding: "8px 2px 14px",
};

const slotGrid = {
  minWidth: "620px",
  display: "grid",
  gridTemplateColumns:
    "repeat(10, minmax(48px, 1fr))",
  gap: "8px",
};

const slotButton = {
  aspectRatio: "1 / 1",
  minHeight: "48px",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: "4px",
  borderRadius: "10px",
  border: "1px solid",
  font: "inherit",
  transition:
    "transform 150ms ease, box-shadow 150ms ease, background 150ms ease",
};

const slotNumber = {
  fontSize: "9px",
  fontWeight: 900,
  lineHeight: 1.15,
  textAlign: "center",
};

const slotMessage = {
  padding: "30px 18px",
  borderRadius: "16px",
  border: "1px dashed rgba(215,181,109,0.25)",
  color: "#a99e8f",
  textAlign: "center",
  fontSize: "13px",
};

const slotErrorMessage = {
  ...slotMessage,
  border: "1px solid rgba(255,130,130,0.34)",
  color: "#ffb2b2",
  background: "rgba(255,90,90,0.055)",
};

const slotLegend = {
  display: "flex",
  flexWrap: "wrap",
  gap: "15px",
  marginTop: "12px",
  color: "#9c9284",
  fontSize: "11px",
};

const legendItem = {
  display: "flex",
  alignItems: "center",
  gap: "7px",
};

const legendBox = {
  width: "13px",
  height: "13px",
  borderRadius: "4px",
  border: "1px solid rgba(215,181,109,0.24)",
};

const summaryCard = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  flexWrap: "wrap",
  gap: "18px",
  marginTop: "24px",
  padding: "18px",
  borderRadius: "20px",
  border: "1px solid rgba(215,181,109,0.26)",
  background: "rgba(215,181,109,0.06)",
};

const selectionSummary = {
  display: "flex",
  flexWrap: "wrap",
  gap: "18px 30px",
};

const summaryLabel = {
  color: "#958a7b",
  fontSize: "10px",
  fontWeight: 900,
  letterSpacing: "0.14em",
};

const summaryValue = {
  marginTop: "6px",
  color: "#f2c879",
  fontSize: "17px",
  fontWeight: 900,
};

const navigationActions = {
  display: "flex",
  flexWrap: "wrap",
  justifyContent: "flex-end",
  gap: "10px",
};

const continueButton = {
  minWidth: "150px",
  padding: "13px 20px",
  border: "none",
  borderRadius: "999px",
  color: "#111111",
  fontSize: "13px",
  fontWeight: 900,
  letterSpacing: "0.05em",
  textTransform: "uppercase",
};

const backButton = {
  minWidth: "120px",
  padding: "13px 20px",
  borderRadius: "999px",
  border: "1px solid rgba(215,181,109,0.35)",
  background: "rgba(255,255,255,0.04)",
  color: "#f2c879",
  cursor: "pointer",
  fontSize: "13px",
  fontWeight: 900,
  letterSpacing: "0.04em",
  textTransform: "uppercase",
};

const testNote = {
  margin: "16px 0 0",
  color: "#847a6d",
  fontSize: "12px",
  textAlign: "center",
  lineHeight: 1.5,
};

const reservationErrorBox = {
  display: "grid",
  gap: "6px",
  marginTop: "20px",
  padding: "15px 18px",
  borderRadius: "17px",
  border: "1px solid rgba(255,130,130,0.4)",
  background: "rgba(255,70,70,0.07)",
  color: "#ffb5b5",
  fontSize: "13px",
  lineHeight: 1.5,
};

const recoveryLoadingBox = {
  marginBottom: "22px",
  padding: "14px 18px",
  borderRadius: "17px",
  border: "1px solid rgba(215,181,109,0.28)",
  background: "rgba(215,181,109,0.07)",
  color: "#d8cdbd",
  fontSize: "13px",
  lineHeight: 1.5,
};

const flowNoticeBox = {
  display: "flex",
  alignItems: "flex-start",
  gap: "12px",
  marginBottom: "22px",
  padding: "15px 18px",
  borderRadius: "17px",
  border: "1px solid rgba(112, 214, 154, 0.42)",
  background: "rgba(70, 190, 120, 0.09)",
  color: "#c9f3d9",
  fontSize: "13px",
  lineHeight: 1.5,
};

const flowNoticeIcon = {
  width: "25px",
  height: "25px",
  flexShrink: 0,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  borderRadius: "50%",
  background: "rgba(112, 214, 154, 0.18)",
  color: "#8ce7af",
  fontWeight: 900,
};

const flowNoticeText = {
  display: "grid",
  gap: "3px",
};

const reservedPositionCard = {
  display: "flex",
  alignItems: "center",
  gap: "18px",
  marginTop: "22px",
  padding: "22px",
  borderRadius: "22px",
  border: "1px solid rgba(215,181,109,0.32)",
  background:
    "linear-gradient(135deg, rgba(215,181,109,0.12), rgba(255,255,255,0.03))",
};

const reservedPositionIcon = {
  width: "54px",
  height: "54px",
  flexShrink: 0,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  borderRadius: "50%",
  background: "#d7b56d",
  color: "#111",
  fontSize: "24px",
  fontWeight: 900,
};

const reservedPositionTitle = {
  color: "#ffffff",
  fontSize: "20px",
  fontWeight: 900,
};

const reservedPositionDetails = {
  marginTop: "7px",
  color: "#d8cdbd",
  fontSize: "14px",
  lineHeight: 1.5,
};

const reservedPositionCode = {
  marginTop: "7px",
  color: "#f2c879",
  fontSize: "12px",
  fontWeight: 900,
  letterSpacing: "0.05em",
  overflowWrap: "anywhere",
};

const uploadLayout = {
  display: "grid",
  gridTemplateColumns:
    "repeat(auto-fit, minmax(280px, 1fr))",
  gap: "20px",
  marginTop: "24px",
};

const uploadColumn = {
  display: "grid",
  alignContent: "start",
  gap: "18px",
};

const previewColumn = {
  minWidth: 0,
};

const filePicker = {
  minHeight: "235px",
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  padding: "24px",
  boxSizing: "border-box",
  borderRadius: "22px",
  border: "1px dashed rgba(215,181,109,0.45)",
  background: "rgba(255,255,255,0.025)",
  cursor: "pointer",
  textAlign: "center",
};

const hiddenFileInput = {
  position: "absolute",
  width: "1px",
  height: "1px",
  opacity: 0,
  pointerEvents: "none",
};

const filePickerIcon = {
  fontSize: "38px",
};

const filePickerTitle = {
  marginTop: "12px",
  color: "#ffffff",
  fontSize: "20px",
  fontWeight: 900,
};

const filePickerText = {
  marginTop: "8px",
  color: "#9e9487",
  fontSize: "12px",
  lineHeight: 1.5,
};

const filePickerButton = {
  marginTop: "17px",
  padding: "10px 16px",
  borderRadius: "999px",
  color: "#111111",
  fontSize: "11px",
  fontWeight: 900,
  letterSpacing: "0.07em",
  textTransform: "uppercase",
};

const selectedFileInformation = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  flexWrap: "wrap",
  gap: "8px",
  padding: "12px 14px",
  borderRadius: "14px",
  border: "1px solid rgba(215,181,109,0.22)",
  background: "rgba(215,181,109,0.055)",
  color: "#d9cebf",
  fontSize: "12px",
  overflowWrap: "anywhere",
};

const fieldGroup = {
  position: "relative",
  display: "grid",
  gap: "9px",
};

const fieldLabel = {
  color: "#d7b56d",
  fontSize: "11px",
  fontWeight: 900,
  letterSpacing: "0.12em",
  textTransform: "uppercase",
};

const noteTextarea = {
  width: "100%",
  minHeight: "135px",
  padding: "15px",
  boxSizing: "border-box",
  resize: "vertical",
  borderRadius: "16px",
  border: "1px solid rgba(215,181,109,0.25)",
  outline: "none",
  background: "rgba(255,255,255,0.045)",
  color: "#ffffff",
  fontFamily: "Arial, sans-serif",
  fontSize: "14px",
  lineHeight: 1.55,
};

const characterCounter = {
  justifySelf: "end",
  color: "#847b70",
  fontSize: "10px",
};

const previewLabel = {
  marginBottom: "9px",
  color: "#d7b56d",
  fontSize: "11px",
  fontWeight: 900,
  letterSpacing: "0.12em",
};

const previewFrame = {
  width: "100%",
  aspectRatio: "1 / 1",
  overflow: "hidden",
  borderRadius: "22px",
  border: "1px solid rgba(215,181,109,0.25)",
  background: "#050505",
};

const previewImage = {
  width: "100%",
  height: "100%",
  display: "block",
  objectFit: "contain",
};

const emptyPreview = {
  width: "100%",
  height: "100%",
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  padding: "24px",
  boxSizing: "border-box",
  color: "#847b70",
  textAlign: "center",
};

const emptyPreviewIcon = {
  fontSize: "40px",
  opacity: 0.55,
};

const emptyPreviewTitle = {
  marginTop: "12px",
  color: "#b8ad9e",
  fontSize: "16px",
  fontWeight: 800,
};

const emptyPreviewText = {
  marginTop: "7px",
  fontSize: "12px",
  lineHeight: 1.5,
};

const confirmationArea = {
  display: "grid",
  gap: "12px",
  marginTop: "22px",
  padding: "18px",
  borderRadius: "18px",
  border: "1px solid rgba(215,181,109,0.2)",
  background: "rgba(255,255,255,0.025)",
};

const confirmationLabel = {
  display: "flex",
  alignItems: "flex-start",
  gap: "11px",
  color: "#bdb2a3",
  fontSize: "12px",
  lineHeight: 1.55,
  cursor: "pointer",
};

const confirmationCheckbox = {
  marginTop: "3px",
  flexShrink: 0,
  accentColor: "#d7b56d",
};

const uploadErrorBox = {
  marginTop: "16px",
  padding: "14px 16px",
  borderRadius: "15px",
  border: "1px solid rgba(255,130,130,0.38)",
  background: "rgba(255,70,70,0.07)",
  color: "#ffb5b5",
  fontSize: "12px",
  lineHeight: 1.5,
};

const submitMemoryButton = {
  width: "100%",
  marginTop: "18px",
  padding: "15px 20px",
  border: "none",
  borderRadius: "999px",
  color: "#111111",
  fontSize: "13px",
  fontWeight: 900,
  letterSpacing: "0.06em",
  textTransform: "uppercase",
};

const reviewNotice = {
  marginTop: "12px",
  color: "#8f8578",
  fontSize: "11px",
  lineHeight: 1.55,
  textAlign: "center",
};
