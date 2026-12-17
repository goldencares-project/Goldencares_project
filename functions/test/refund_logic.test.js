const test = require("node:test");
const assert = require("node:assert/strict");

const {
    computeRefundPolicy,
    determineCancellationTransition,
    getBookingScheduledDate,
} = require("../lib/refund_logic");

test("computeRefundPolicy applies 3% fee when cancelled >3h before service (early tier)", () => {
    const now = new Date("2026-03-30T10:00:00.000Z");
    const booking = {
        startTime: {
            toDate: () => new Date("2026-03-31T10:00:00.000Z"),
        },
    };

    const result = computeRefundPolicy(10000, booking, now);

    assert.equal(result.isFullRefund, false);
    assert.equal(result.tier, "early");
    assert.equal(result.feePercent, 3);
    assert.equal(result.refundPercent, 97);
    assert.equal(result.refundAmountPaise, 9700);
    assert.equal(result.cancellationFeePaise, 300);
    assert.equal(result.platformFeePaise, 200);
});

test("computeRefundPolicy applies 30% fee when cancelled <=3h before service (late tier)", () => {
    const now = new Date("2026-03-30T10:00:00.000Z");
    const booking = {
        startTime: {
            toDate: () => new Date("2026-03-30T12:30:00.000Z"),
        },
    };

    const result = computeRefundPolicy(10000, booking, now);

    assert.equal(result.isFullRefund, false);
    assert.equal(result.tier, "late");
    assert.equal(result.feePercent, 30);
    assert.equal(result.refundPercent, 70);
    assert.equal(result.refundAmountPaise, 7000);
    assert.equal(result.cancellationFeePaise, 3000);
    assert.equal(result.platformFeePaise, 200);
});

test("computeRefundPolicy applies 30% fee when exactly 3h before service (boundary condition)", () => {
    const now = new Date("2026-03-30T10:00:00.000Z");
    const booking = {
        startTime: {
            toDate: () => new Date("2026-03-30T13:00:00.000Z"),
        },
    };

    const result = computeRefundPolicy(10000, booking, now);

    assert.equal(result.isFullRefund, false);
    assert.equal(result.tier, "late");
    assert.equal(result.feePercent, 30);
    assert.equal(result.refundPercent, 70);
    assert.equal(result.refundAmountPaise, 7000);
    assert.equal(result.cancellationFeePaise, 3000);
});

test("computeRefundPolicy defaults to 30% fee when startTime is missing", () => {
    const now = new Date("2026-03-30T10:00:00.000Z");
    const booking = {};

    const result = computeRefundPolicy(10000, booking, now);

    assert.equal(result.isFullRefund, false);
    assert.equal(result.tier, "late");
    assert.equal(result.feePercent, 30);
    assert.equal(result.refundPercent, 70);
    assert.equal(result.refundAmountPaise, 7000);
    assert.equal(result.cancellationFeePaise, 3000);
});

test("computeRefundPolicy resolves startTime from date + time string fallback", () => {
    const now = new Date("2026-08-18T04:30:00.000Z");
    const booking = {
        date: {
            toDate: () => new Date("2026-08-18T00:00:00.000Z"),
        },
        time: "03:00 PM",
    };

    const result = computeRefundPolicy(10000, booking, now);

    assert.equal(result.tier, "early");
    assert.equal(result.feePercent, 3);
    assert.equal(result.refundPercent, 97);
    assert.equal(result.refundAmountPaise, 9700);
    assert.equal(result.cancellationFeePaise, 300);
});

test("determineCancellationTransition handles no transaction", () => {
    const result = determineCancellationTransition({
        booking: { status: "pending_payment", transactionId: null },
    });

    assert.equal(result.scenario, "no_transaction");
});

test("determineCancellationTransition handles missing provider payment id", () => {
    const result = determineCancellationTransition({
        booking: { status: "confirmed", transactionId: "tx_1" },
        transactionExists: true,
        transaction: { status: "captured", paymentStatus: "captured", amount: 12000 },
    });

    assert.equal(result.scenario, "provider_payment_id_missing");
});

test("determineCancellationTransition requires gateway refund when payment id exists", () => {
    const now = new Date("2026-03-30T10:00:00.000Z");
    const booking = {
        status: "confirmed",
        transactionId: "tx_1",
        startTime: {
            toDate: () => new Date("2026-03-30T16:00:00.000Z"),
        },
    };
    const transaction = {
        status: "captured",
        paymentStatus: "captured",
        amount: 10000,
        providerPaymentId: "pay_123",
    };

    const result = determineCancellationTransition({
        booking,
        transaction,
        transactionExists: true,
        now,
    });

    assert.equal(result.scenario, "gateway_refund_required");
    assert.equal(result.refundAmountPaise, 9700);
    assert.equal(result.refundPercent, 97);
    assert.equal(result.providerPaymentId, "pay_123");
});

test("determineCancellationTransition marks already_refunded", () => {
    const result = determineCancellationTransition({
        booking: { status: "confirmed", transactionId: "tx_1" },
        transactionExists: true,
        transaction: {
            status: "refunded",
            paymentStatus: "refunded",
            providerPaymentId: "pay_123",
            amount: 10000,
        },
    });

    assert.equal(result.scenario, "already_refunded");
});
