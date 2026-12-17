const test = require("node:test");
const assert = require("node:assert/strict");

const {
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
} = require("../lib/account_deletion");

const DAY_MS = 24 * 60 * 60 * 1000;

test("computeScheduledDeletionAtMs adds the notice period", () => {
    const now = 1_700_000_000_000;
    assert.equal(computeScheduledDeletionAtMs(now), now + NOTICE_PERIOD_DAYS * DAY_MS);
    assert.equal(computeScheduledDeletionAtMs(now, 7), now + 7 * DAY_MS);
});

test("isDeletionEligible requires a clean ledger and no in-flight payout", () => {
    assert.equal(isDeletionEligible({}), true);
    assert.equal(
        isDeletionEligible({ heldPaise: 0, availablePaise: 0, processingPayoutCount: 0 }),
        true
    );
    assert.equal(isDeletionEligible({ heldPaise: 1 }), false);
    assert.equal(isDeletionEligible({ availablePaise: 499 }), false);
    assert.equal(isDeletionEligible({ processingPayoutCount: 1 }), false);
    // Non-numeric garbage is treated as zero rather than blocking forever.
    assert.equal(isDeletionEligible({ heldPaise: "abc" }), true);
});

test("evaluateDeletionExecution waits for the notice period first", () => {
    const scheduledAt = 1_700_000_000_000;
    assert.equal(
        evaluateDeletionExecution({ scheduledAtMs: scheduledAt, nowMs: scheduledAt - 1 }).action,
        "wait_date"
    );
    assert.equal(
        evaluateDeletionExecution({ scheduledAtMs: scheduledAt, nowMs: scheduledAt }).action,
        "execute"
    );
});

test("evaluateDeletionExecution prioritizes blocking obligations in order", () => {
    const base = {
        scheduledAtMs: 1_700_000_000_000,
        nowMs: 1_700_000_000_000 + DAY_MS,
        activeBookingCount: 2,
        heldPaise: 5_000,
        processingPayoutCount: 1,
        availablePaise: 9_000,
        hasVerifiedPayoutDetails: true,
    };

    assert.equal(evaluateDeletionExecution(base).action, "wait_bookings");

    assert.equal(
        evaluateDeletionExecution({ ...base, activeBookingCount: 0 }).action,
        "wait_earnings_hold"
    );

    assert.equal(
        evaluateDeletionExecution({ ...base, activeBookingCount: 0, heldPaise: 0 }).action,
        "wait_payout"
    );

    assert.equal(
        evaluateDeletionExecution({
            ...base,
            activeBookingCount: 0,
            heldPaise: 0,
            processingPayoutCount: 0,
        }).action,
        "auto_payout"
    );

    assert.equal(
        evaluateDeletionExecution({
            ...base,
            activeBookingCount: 0,
            heldPaise: 0,
            processingPayoutCount: 0,
            hasVerifiedPayoutDetails: false,
        }).action,
        "escalate_payout_details"
    );

    assert.equal(
        evaluateDeletionExecution({
            ...base,
            activeBookingCount: 0,
            heldPaise: 0,
            processingPayoutCount: 0,
            availablePaise: 0,
        }).action,
        "execute"
    );
});

test("evaluateDeletionExecution treats a missing scheduled date as wait_date", () => {
    assert.equal(evaluateDeletionExecution({ nowMs: Date.now() }).action, "wait_date");
    assert.equal(evaluateDeletionExecution({ scheduledAtMs: 0, nowMs: Date.now() }).action, "wait_date");
});

test("shouldSendDeletionReminder fires once inside the last 24h window", () => {
    const scheduledAt = 2_000_000_000_000;
    assert.equal(shouldSendDeletionReminder(scheduledAt, scheduledAt - DAY_MS, null), true);
    assert.equal(shouldSendDeletionReminder(scheduledAt, scheduledAt - 1, null), true);
    assert.equal(shouldSendDeletionReminder(scheduledAt, scheduledAt - DAY_MS - 1, null), false);
    assert.equal(shouldSendDeletionReminder(scheduledAt, scheduledAt + 1, null), false);
    assert.equal(
        shouldSendDeletionReminder(scheduledAt, scheduledAt - 1, scheduledAt - DAY_MS),
        false
    );
    assert.equal(shouldSendDeletionReminder(null, Date.now(), null), false);
});

test("isDeletionOverdue respects the grace period", () => {
    const scheduledAt = 2_000_000_000_000;
    assert.equal(isDeletionOverdue(scheduledAt, scheduledAt + OVERDUE_GRACE_DAYS * DAY_MS), false);
    assert.equal(
        isDeletionOverdue(scheduledAt, scheduledAt + OVERDUE_GRACE_DAYS * DAY_MS + 1),
        true
    );
    assert.equal(isDeletionOverdue(null, Date.now()), false);
});

test("anonymization patches match the deleteUserAccount template", () => {
    const ts = { seconds: 1, nanoseconds: 0 };
    const user = userAnonymizationPatch("uid-123", ts);
    assert.equal(user.name, "Deleted User");
    assert.equal(user.email, "deleted_uid-123@anon.local");
    assert.equal(user.role, "deleted");
    assert.equal(user.isActive, false);
    assert.equal(user.verificationStatus, null);
    assert.equal(user.deletedAt, ts);

    const personnel = personnelAnonymizationPatch("uid-123", ts);
    assert.equal(personnel.email, "deleted_uid-123@anon.local");
    assert.equal(personnel.isActive, false);
    assert.equal(personnel.isAvailable, false);
    assert.equal(personnel.isOnline, false);
    assert.equal(personnel.idVerified, false);
    assert.equal(personnel.deletionStatus, "deleted");
});

test("normalizeWhitelistEmail trims and lowercases", () => {
    assert.equal(normalizeWhitelistEmail("  Care@Test.COM "), "care@test.com");
    assert.equal(normalizeWhitelistEmail(null), "");
});

test("blocking booking statuses cover every caregiver obligation", () => {
    for (const status of ["pending_payment", "confirmed", "upcoming", "in_progress", "completion_requested"]) {
        assert.ok(DELETION_BLOCKING_BOOKING_STATUSES.includes(status), status);
    }
});
