const test = require("node:test");
const assert = require("node:assert/strict");
const { __testing } = require("../src/kyc");
const { __testing: activationTesting } = require("../src/activation");
const { __testing: paymentTesting } = require("../src/payments");

test("new activation state starts incomplete", () => {
  assert.deepEqual(activationTesting.activationState({}), {
    emailVerified: false,
    phoneVerified: false,
    complete: false,
  });
  assert.deepEqual(activationTesting.activationState({ activation: { emailVerified: true, complete: true } }), {
    emailVerified: true,
    phoneVerified: false,
    complete: true,
  });
});

test("web booking drafts ignore client price and require real details", () => {
  const draft = paymentTesting.normalizeWebBookingDraft(
    {
      id: "draft-1",
      serviceId: "9",
      serviceName: "Evening Outing",
      duration: "2 hours",
      duration_hours: 2,
      price: 1,
      preferred_date: "2026-11-28",
      preferred_time: "Afternoon (12–4 pm)",
      address: "Sector 21",
      city: "Chandigarh",
      full_name: "Test User",
      phone: "+919955638062",
      elderName: "Test Senior",
      elderAge: 72,
    },
    "uid-1",
    "draft-1"
  );
  assert.equal(draft.userId, "uid-1");
  assert.equal(draft.price, undefined);
  assert.equal(draft.paymentStatus, "pending_payment");
  assert.throws(
    () => paymentTesting.normalizeWebBookingDraft({ serviceId: "9", duration_hours: 2, elderAge: 72 }, "uid-1", "draft-2"),
    /Missing booking detail/
  );
  assert.throws(
    () => paymentTesting.normalizeWebBookingDraft({ id: "other" }, "uid-1", "draft-3"),
    /does not match/
  );
});

test("paid booking is created from a verified draft", () => {
  const booking = paymentTesting.buildPaidBookingFromDraft(
    { serviceId: "9", elderName: "Test Senior", status: "new", paymentStatus: "pending_payment" },
    "pay_123",
    "tx_123",
    69900
  );
  assert.equal(booking.status, "confirmed");
  assert.equal(booking.paymentStatus, "paid");
  assert.equal(booking.paymentId, "pay_123");
  assert.equal(booking.transactionId, "tx_123");
  assert.equal(booking.price, 699);
});

test("UIDAI referenceId exposes the last Aadhaar digit from its first four chars", () => {
  assert.equal(__testing.aadhaarLastDigit("363220181001134543123"), 2);
  assert.equal(__testing.aadhaarLastDigit("123020181001134543123"), 0);
  assert.equal(__testing.aadhaarLastDigit("bad"), null);
});

test("UIDAI hash is deterministic and changes with share code", () => {
  const first = __testing.uidaiHash("abc@gm.com", "Lock@487", 2);
  assert.match(first, /^[a-f0-9]{64}$/);
  assert.equal(first, __testing.uidaiHash("abc@gm.com", "Lock@487", 2));
  assert.notEqual(first, __testing.uidaiHash("abc@gm.com", "Other@487", 2));
});

test("normalizers accept UIDAI and form date/gender formats", () => {
  assert.equal(__testing.normalizeDob("02-11-1995"), "1995-11-02");
  assert.equal(__testing.normalizeDob("1995-11-02"), "1995-11-02");
  assert.equal(__testing.normalizeGender("Female"), "F");
  assert.equal(__testing.normalizeGender("M"), "M");
});
