/**
 * Pure logic for caregiver scheduled account deletion.
 *
 * Dependency-free (same pattern as lib/earnings_logic.js) so node --test can
 * exercise every rule without Firestore. Firestore-touching callers:
 *   - src/caregiver_deletion.js  (schedule/cancel callables)
 *   - src/scheduled.js           (hourly executor cron)
 *   - src/users.js               (immediate self-service deletion)
 *
 * Lifecycle: schedule -> unbookable immediately -> executor waits for the
 * notice period AND zero pending obligations -> anonymize + delete auth user.
 * Cancelling before execution restores bookability.
 */

const NOTICE_PERIOD_DAYS = 15;
const OVERDUE_GRACE_DAYS = 7;
const REMINDER_WINDOW_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

// Booking statuses that tie a caregiver to pending work. `pending_payment` is
// transient (the expiry cron drops it within minutes) but still blocks so the
// executor never deletes under a live payment attempt.
const DELETION_BLOCKING_BOOKING_STATUSES = [
  "pending_payment",
  "confirmed",
  "upcoming",
  "in_progress",
  "completion_requested",
];

// Earliest executor run for a deletion requested at `requestedAtMs`.
function computeScheduledDeletionAtMs(requestedAtMs, noticeDays = NOTICE_PERIOD_DAYS) {
  return requestedAtMs + noticeDays * DAY_MS;
}

// Coerce ledger counters to numbers; garbage/NaN counts as zero so a malformed
// field can never wedge deletion permanently.
function countOrZero(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

// True when the executor may delete now: no money parked on the ledger and no
// payout in flight. (Held earnings are covered via heldPaise; the hourly
// release cron moves them to available, after which auto-payout drains them.)
function isDeletionEligible({
  heldPaise = 0,
  availablePaise = 0,
  processingPayoutCount = 0,
} = {}) {
  return (
    countOrZero(heldPaise) <= 0 &&
    countOrZero(availablePaise) <= 0 &&
    countOrZero(processingPayoutCount) <= 0
  );
}

// One decision point for the executor cron so the scheduled body stays thin.
// Returns an action the caller maps onto behavior:
//   wait_date / wait_bookings / wait_earnings_hold / wait_payout /
//   auto_payout / escalate_payout_details / execute
function evaluateDeletionExecution({
  scheduledAtMs,
  nowMs,
  activeBookingCount = 0,
  heldPaise = 0,
  availablePaise = 0,
  processingPayoutCount = 0,
  hasVerifiedPayoutDetails = false,
} = {}) {
  if (!(Number(scheduledAtMs) > 0) || nowMs < scheduledAtMs) {
    return { action: "wait_date" };
  }
  if (countOrZero(activeBookingCount) > 0) return { action: "wait_bookings" };
  if (countOrZero(heldPaise) > 0) return { action: "wait_earnings_hold" };
  if (countOrZero(processingPayoutCount) > 0) return { action: "wait_payout" };
  if (countOrZero(availablePaise) > 0) {
    return hasVerifiedPayoutDetails
      ? { action: "auto_payout" }
      : { action: "escalate_payout_details" };
  }
  return { action: "execute" };
}

// Send the T-1 reminder exactly once, inside the last 24h before execution.
function shouldSendDeletionReminder(scheduledAtMs, nowMs, reminderSentAt) {
  if (!Number.isFinite(Number(scheduledAtMs)) || Number(scheduledAtMs) <= 0) {
    return false;
  }
  if (reminderSentAt) return false;
  const msUntil = scheduledAtMs - nowMs;
  return msUntil > 0 && msUntil <= REMINDER_WINDOW_MS;
}

// True once the notice window passed by more than the grace period and the
// executor still could not delete (used to raise a single admin issue).
function isDeletionOverdue(scheduledAtMs, nowMs, graceDays = OVERDUE_GRACE_DAYS) {
  if (!Number.isFinite(Number(scheduledAtMs)) || Number(scheduledAtMs) <= 0) {
    return false;
  }
  return nowMs - scheduledAtMs > graceDays * DAY_MS;
}

/**
 * Anonymization patches shared by the immediate self-service deletion
 * (users.deleteUserAccount) and the scheduled executor, so both paths stay
 * byte-identical. Values only — callers add Firestore-specific removals
 * (e.g. `kyc: admin.firestore.FieldValue.delete()`) and timestamps via the
 * `deletedAt`/`updatedAt` argument.
 */
function userAnonymizationPatch(uid, deletedAt) {
  return {
    name: "Deleted User",
    email: `deleted_${uid}@anon.local`,
    phone: null,
    fcmToken: null,
    profileImage: null,
    emergencyContacts: [],
    address: "",
    street: "",
    city: "",
    state: "",
    pincode: "",
    latitude: null,
    longitude: null,
    verificationStatus: null,
    isActive: false,
    role: "deleted",
    deletedAt,
    updatedAt: deletedAt,
  };
}

function personnelAnonymizationPatch(uid, deletedAt) {
  return {
    name: "Deleted User",
    email: `deleted_${uid}@anon.local`,
    phone: null,
    imageUrl: "",
    isActive: false,
    isAvailable: false,
    isOnline: false,
    idVerified: false,
    deletionStatus: "deleted",
    deletedAt,
    updatedAt: deletedAt,
  };
}

// whitelisted_partners docs are keyed by the normalized signup email.
function normalizeWhitelistEmail(email) {
  return String(email || "").trim().toLowerCase();
}

module.exports = {
  NOTICE_PERIOD_DAYS,
  OVERDUE_GRACE_DAYS,
  DELETION_BLOCKING_BOOKING_STATUSES,
  computeScheduledDeletionAtMs,
  isDeletionEligible,
  evaluateDeletionExecution,
  shouldSendDeletionReminder,
  isDeletionOverdue,
  userAnonymizationPatch,
  personnelAnonymizationPatch,
  normalizeWhitelistEmail,
};
