/**
 * Default tier configuration:
 * - More than 3 hours before service: 3% cancellation fee (97% refund).
 * - Within 3 hours of service: 30% cancellation fee (70% refund).
 * - Cutoff: strictly > 3 hours for early tier.
 */
const DEFAULT_REFUND_POLICY = Object.freeze({
    earlyFeePercent: 3,
    lateFeePercent: 30,
    cutoffHours: 3,
    platformFeePercent: 2,
});

const NON_CANCELLABLE_STATUSES = new Set([
    "cancelled",
    "completed",
    "caregiver_noshow",
    "expired",
]);

function toPaise(value) {
    const amount = Number(value || 0);
    if (!Number.isFinite(amount) || amount <= 0) {
        return 0;
    }
    return Math.round(amount);
}

/**
 * Resolves the scheduled service start DateTime from a booking object.
 * Priority:
 * 1. booking.startTime Timestamp / Date / ISO string.
 * 2. Fallback: booking.date Timestamp + booking.time string ("10:00 AM" / "14:30").
 * Returns null if unresolvable (triggers safe late-tier default).
 */
function getBookingScheduledDate(booking) {
    if (!booking || typeof booking !== "object") {
        return null;
    }

    const startTimeField = booking.startTime;
    if (startTimeField && typeof startTimeField.toDate === "function") {
        const d = startTimeField.toDate();
        if (d instanceof Date && !Number.isNaN(d.getTime())) return d;
    }
    if (startTimeField instanceof Date && !Number.isNaN(startTimeField.getTime())) {
        return startTimeField;
    }
    if (typeof startTimeField === "string") {
        const parsed = new Date(startTimeField);
        if (!Number.isNaN(parsed.getTime())) return parsed;
    }

    // Fallback: combine booking.date Timestamp + booking.time string ("10:00 AM" or "10:00")
    const dateField = booking.date;
    const timeField = booking.startTimeString || booking.time;
    if (dateField && timeField) {
        let dateObj = null;
        if (typeof dateField.toDate === "function") {
            dateObj = dateField.toDate();
        } else if (dateField instanceof Date) {
            dateObj = dateField;
        } else if (typeof dateField === "string") {
            const parsed = new Date(dateField);
            if (!Number.isNaN(parsed.getTime())) dateObj = parsed;
        }

        if (dateObj && !Number.isNaN(dateObj.getTime())) {
            const timeMatch = String(timeField).trim().match(/(\d{1,2}):(\d{2})\s*(AM|PM)?/i);
            if (timeMatch) {
                let hours = parseInt(timeMatch[1], 10);
                const mins = parseInt(timeMatch[2], 10);
                const meridiem = (timeMatch[3] || "").toUpperCase();
                if (meridiem === "PM" && hours !== 12) hours += 12;
                if (meridiem === "AM" && hours === 12) hours = 0;
                const result = new Date(dateObj);
                result.setHours(hours, mins, 0, 0);
                return result;
            }
        }
    }
    return null;
}

/**
 * Computes refund and fee amounts in paise based on time notice.
 * - If cancelled > 3 hours before service: 3% fee (97% refund).
 * - If cancelled <= 3 hours or time cannot be verified: 30% fee (70% refund).
 */
function computeRefundPolicy(totalPaidPaise, booking = {}, now = new Date(), policy = DEFAULT_REFUND_POLICY) {
    const safeTotalPaidPaise = toPaise(totalPaidPaise);
    const cutoffHours = Number(policy.cutoffHours ?? 3);
    const cutoffMs = cutoffHours * 60 * 60 * 1000;
    const scheduledDate = getBookingScheduledDate(booking);
    const nowDate = now instanceof Date ? now : (now ? new Date(now) : new Date());

    const isEarlyTier = scheduledDate != null &&
        (scheduledDate.getTime() - nowDate.getTime()) > cutoffMs;

    const feePercent = isEarlyTier
        ? Number(policy.earlyFeePercent ?? 3)
        : Number(policy.lateFeePercent ?? 30);
    const refundPercent = 100 - feePercent;
    const tier = isEarlyTier ? "early" : "late";
    const isFullRefund = false;
    const refundAmountPaise = Math.max(0, Math.round((safeTotalPaidPaise * refundPercent) / 100));
    const cancellationFeePaise = Math.max(0, safeTotalPaidPaise - refundAmountPaise);
    const platformFeePaise = Math.max(
        0,
        Math.round(safeTotalPaidPaise * ((policy.platformFeePercent ?? 2) / 100))
    );

    return {
        isFullRefund,
        tier,
        feePercent,
        refundPercent,
        refundAmountPaise,
        cancellationFeePaise,
        platformFeePaise,
    };
}

function determineCancellationTransition({
    booking = {},
    transaction = null,
    transactionExists = false,
    policy = DEFAULT_REFUND_POLICY,
    now = new Date(),
}) {
    const status = String(booking.status || "").toLowerCase();
    if (NON_CANCELLABLE_STATUSES.has(status)) {
        return { scenario: "already_cancelled" };
    }

    const bookingTransactionId = booking.transactionId || null;
    if (!bookingTransactionId) {
        return { scenario: "no_transaction" };
    }

    if (!transactionExists || !transaction) {
        return { scenario: "transaction_missing" };
    }

    const txStatus = String(transaction.status || "").toLowerCase();
    const txPaymentStatus = String(transaction.paymentStatus || "").toLowerCase();
    if (txStatus === "refunded" || txPaymentStatus === "refunded") {
        return { scenario: "already_refunded" };
    }

    const providerPaymentId = String(transaction.providerPaymentId || "").trim();
    if (!providerPaymentId) {
        return { scenario: "provider_payment_id_missing" };
    }

    const totalPaidPaise = toPaise(transaction.amount);
    const policyResult = computeRefundPolicy(totalPaidPaise, booking, now, policy);

    return {
        scenario: policyResult.refundAmountPaise > 0 ? "gateway_refund_required" : "refund_amount_zero",
        providerPaymentId,
        totalPaidPaise,
        ...policyResult,
    };
}

module.exports = {
    DEFAULT_REFUND_POLICY,
    NON_CANCELLABLE_STATUSES,
    getBookingScheduledDate,
    computeRefundPolicy,
    determineCancellationTransition,
};
