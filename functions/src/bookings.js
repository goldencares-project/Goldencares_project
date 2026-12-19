const {
  admin,
  getDb,
  logSystemIssue,
  onCall,
  HttpsError,
  crypto,
  RAZORPAY_KEY_ID_LIVE,
  RAZORPAY_KEY_SECRET_LIVE,
  RAZORPAY_KEY_ID_TEST,
  RAZORPAY_KEY_SECRET_TEST,
  processBookingCancellationWithRefund,
  sendPushNotification,
  getTaxConfig,
  getPayoutConfig,
  getMatchingRadiusKm,
  getConfiguredPlatformFeePercent,
  resolveFeePercent,
  getFinancialYear,
  resolveEffectiveTdsPercent,
  computeBookingSplit,
  resolveAvailableAt,
  EARNINGS_SCHEMA_VERSION,
  clampWords,
} = require("./common");
const { getAdminContext } = require("./admin");
const { getBookingScheduledDate } = require("../lib/refund_logic");
const { haversineKm, isValidCoordinatePair, roundDistanceKm } = require("../lib/geo");
const {
  K_DAY_SLOTS,
  SLOT_COOLDOWN_MS,
  isAdminApproved,
  isEligibleCaregiverDoc,
  isPendingDeletion,
  istDateString,
  loadCaregiverLocationMap,
} = require("./caregiver_pool");

// Admin overrides must go through the same strict session pipeline as the
// admin_* callables. A stale `admin` custom claim alone is not sufficient.
async function hasStrictAdminSession(request) {
  try {
    await getAdminContext(request);
    return true;
  } catch {
    return false;
  }
}

function generateOtpCode() {
  return String(crypto.randomInt(100000, 1000000));
}

function hashOtp(otp, bookingId, userId, salt) {
  const key = `${String(bookingId || "").trim()}:${String(userId || "").trim()}:${String(salt || "").trim()}`;
  return crypto.createHmac("sha256", key).update(String(otp || "").trim()).digest("hex");
}

function safeEqualHash(left, right) {
  const leftBuf = Buffer.from(String(left || ""));
  const rightBuf = Buffer.from(String(right || ""));
  if (leftBuf.length !== rightBuf.length || leftBuf.length === 0) {
    return false;
  }
  return crypto.timingSafeEqual(leftBuf, rightBuf);
}

function toTimestampMillis(value) {
  if (!value) {
    return 0;
  }
  if (typeof value.toDate === "function") {
    const date = value.toDate();
    return Number.isFinite(date?.getTime?.()) ? date.getTime() : 0;
  }
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.getTime() : 0;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : 0;
  }
  return 0;
}

function normalizeId(value) {
  return String(value || "").trim().toLowerCase();
}

// Product requirement: one fixed code is shared for arrival and completion.
const STATIC_OTP = "728988";
const OTP_MAX_ATTEMPTS = 5;
const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_GENERATE_COOLDOWN_MS = 30 * 1000;
const OTP_VERIFY_ATTEMPT_COOLDOWN_MS = 1500;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

// Caregiver vetting/eligibility predicates and slot constants live in
// caregiver_pool.js - shared with payments.js so the pre-payment fulfillment
// gate evaluates the exact same pool the availability callables advertise.

function toIstDateKey(value) {
  let date = value && typeof value.toDate === "function" ? value.toDate() : value;
  if (typeof date === "string") {
    date = new Date(date);
  }
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    return null;
  }

  const istDate = new Date(date.getTime() + IST_OFFSET_MS);
  return `${istDate.getUTCFullYear()}-${String(istDate.getUTCMonth() + 1).padStart(2, "0")}-${String(istDate.getUTCDate()).padStart(2, "0")}`;
}

function isBookingDateTodayIst(bookingDateTs) {
  const bookingDateKey = toIstDateKey(bookingDateTs);
  const todayDateKey = toIstDateKey(new Date());
  return Boolean(bookingDateKey && todayDateKey && bookingDateKey === todayDateKey);
}

// The code is static and must stay usable for the entire visit day, without
// asking the family to refresh it.
function otpExpiryForBooking(booking) {
  const dateKey = toIstDateKey(booking?.date || booking?.preferred_date || booking?.startTime);
  if (!dateKey) {
    return new Date(Date.now() + OTP_TTL_MS);
  }
  const [year, month, day] = dateKey.split("-").map(Number);
  // End of that IST day = next IST midnight minus 1ms.
  return new Date(Date.UTC(year, month - 1, day + 1) - IST_OFFSET_MS - 1);
}

// Pick-order feed: only today's and future bookings are eligible, and the feed
// never exposes addresses, elder notes, customer names, or phone numbers. The
// quoted price is intentionally included so a caregiver can decide before picking.
const PICK_ORDER_STATUSES = new Set([
  "new",
  "confirmed",
  "upcoming",
  "in_progress",
  "completion_requested",
]);

function pickOrderDateKey(booking) {
  const raw = booking?.date || booking?.preferred_date || booking?.startTime;
  if (!raw) return null;
  if (typeof raw === "string") {
    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? null : toIstDateKey(parsed);
  }
  if (typeof raw.toDate === "function") return toIstDateKey(raw.toDate());
  if (raw instanceof Date) return toIstDateKey(raw);
  return null;
}

const PICK_ORDER_PRICES_INR = { 1: 299, 2: 399, 3: 599 };

function pickOrderPriceInr(booking) {
  const raw = Number(
    booking?.priceInr ?? booking?.totalAmount ?? booking?.price ?? booking?.amount ?? 0
  );
  if (Number.isFinite(raw) && raw > 0) {
    // Older records can store paise; web bookings store rupees.
    const looksLikePaise = Number(booking?.schemaVersion) >= 1 || raw > 10000;
    return looksLikePaise ? Math.round(raw) / 100 : raw;
  }
  const paise = Number(booking?.totalPaise ?? booking?.amountInPaise ?? 0);
  if (Number.isFinite(paise) && paise > 0) {
    return Math.round(paise / 100);
  }
  const hours = Number(booking?.duration_hours);
  const match = String(booking?.duration || "").trim().match(/^([1-3])\s*hours?$/i);
  const key = Number.isInteger(hours) && hours >= 1 && hours <= 3 ? hours : match ? Number(match[1]) : null;
  return key ? PICK_ORDER_PRICES_INR[key] : null;
}

async function requireCaregiver(request) {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Login required");
  }
  const db = getDb();
  const snap = await db.collection("users").doc(request.auth.uid).get();
  const profile = snap.exists ? snap.data() || {} : {};
  const isStrictAdmin = await hasStrictAdminSession(request);
  if (profile.role !== "caregiver" && !isStrictAdmin) {
    throw new HttpsError("permission-denied", "Caregivers only");
  }
  // New accounts cannot reach the order feed until email + mobile activation is
  // complete and their masked-Aadhaar KYC has been verified. Legacy accounts
  // without these new fields keep their existing behaviour.
  if (!isStrictAdmin && profile.activation && profile.activation.complete !== true) {
    throw new HttpsError("permission-denied", "ACTIVATION_REQUIRED");
  }
  if (!isStrictAdmin) {
    const personnelSnap = await db.collection("servicePersonnel").doc(request.auth.uid).get();
    const personnel = personnelSnap.exists ? personnelSnap.data() || {} : {};
    const kyc = personnel.kyc || profile.kyc || null;
    if (kyc && kyc.status !== "verified") {
      throw new HttpsError("permission-denied", "KYC_REQUIRED");
    }
  }
  return { uid: request.auth.uid, profile };
}

const CONFIRMATION_HOLD_MS = 7 * 60 * 1000;
const CAREGIVER_ACTIVE_STATUSES = new Set([
  "confirmed",
  "upcoming",
  "in_progress",
  "completion_requested",
]);

function isHoldActive(booking, nowMs = Date.now()) {
  if (!booking?.pendingCaregiverId) return false;
  const expiresMs = toTimestampMillis(booking.pendingConfirmationExpiresAt);
  return expiresMs > nowMs;
}

exports.getPickOrders = onCall(
  { enforceAppCheck: false, cors: true },
  async (request) => {
    const { uid } = await requireCaregiver(request);
    const db = getDb();
    const nowMs = Date.now();
    const todayKey = toIstDateKey(new Date(nowMs));

    const reqLat = Number(request.data?.lat);
    const reqLng = Number(request.data?.lng);
    let cgCoords = isValidCoordinatePair(reqLat, reqLng) ? { lat: reqLat, lng: reqLng } : null;
    if (!cgCoords) {
      const privSnap = await db.collection("servicePersonnel").doc(uid).collection("private").doc("location").get();
      if (privSnap.exists) {
        const pLat = Number(privSnap.data()?.lat ?? privSnap.data()?.latitude);
        const pLng = Number(privSnap.data()?.lng ?? privSnap.data()?.longitude);
        if (isValidCoordinatePair(pLat, pLng)) cgCoords = { lat: pLat, lng: pLng };
      }
    }

    const snap = await db.collection("bookings").limit(100).get();
    const recent = snap.docs
      .map((docSnap) => ({ id: docSnap.id, ...(docSnap.data() || {}) }))
      .sort((a, b) => toTimestampMillis(b.createdAt) - toTimestampMillis(a.createdAt));

    let hasActiveAssigned = false;
    let pendingConfirmation = null;
    const orders = [];

    for (const booking of recent) {
      const assignedUid = booking.servicePersonnelId || booking.caregiverId;
      if (assignedUid === uid && CAREGIVER_ACTIVE_STATUSES.has(String(booking.status || ""))) {
        hasActiveAssigned = true;
      }

      if (booking.pendingCaregiverId === uid && booking.status === "pending_user_confirmation") {
        if (isHoldActive(booking, nowMs)) {
          pendingConfirmation = {
            bookingId: booking.id,
            jobType: booking.serviceName || booking.service_name || "Companion visit",
            location: booking.city || "Location to confirm",
            city: booking.city || "",
            area: booking.address || booking.location?.address || "",
            date: pickOrderDateKey(booking) || "",
            time: booking.time || booking.preferred_time || "",
            duration: booking.duration || "",
            priceInr: pickOrderPriceInr(booking),
            expiresAtMs: toTimestampMillis(booking.pendingConfirmationExpiresAt),
          };
        } else {
          // Hold expired: release asynchronously so the order returns to the pool.
          db.collection("bookings").doc(booking.id).update({
            status: booking.preHoldStatus || "confirmed",
            pendingCaregiverId: null,
            pendingCaregiverSnapshot: null,
            pendingConfirmationRequestedAt: null,
            pendingConfirmationExpiresAt: null,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          }).catch(() => {});
        }
        continue;
      }

      // Once assigned or held by another caregiver, hide from the open feed.
      if (assignedUid) continue;
      if (booking.status === "pending_user_confirmation" && isHoldActive(booking, nowMs)) continue;

      const paymentStatus = String(booking.paymentStatus || "").toLowerCase().trim();
      if (!["paid", "cod"].includes(paymentStatus)) continue;
      const dateKey = pickOrderDateKey(booking);
      if (!dateKey || dateKey < todayKey || !PICK_ORDER_STATUSES.has(booking.status)) continue;

      const bLat = Number(booking.lat ?? booking.location?.lat ?? booking.location?.latitude);
      const bLng = Number(booking.lng ?? booking.location?.lng ?? booking.location?.longitude);
      const distanceKm = cgCoords && isValidCoordinatePair(bLat, bLng)
        ? roundDistanceKm(haversineKm(cgCoords.lat, cgCoords.lng, bLat, bLng))
        : null;

      orders.push({
        id: booking.id,
        jobType: booking.serviceName || booking.service_name || "Companion visit",
        location: booking.city || "Location to confirm",
        city: booking.city || "",
        area: booking.address || booking.location?.address || "",
        date: dateKey,
        time: booking.time || booking.preferred_time || "",
        duration: booking.duration || "",
        priceInr: pickOrderPriceInr(booking),
        distanceKm,
        _createdMs: toTimestampMillis(booking.createdAt),
      });
    }

    orders.sort((a, b) => {
      if (a.distanceKm != null && b.distanceKm != null && a.distanceKm !== b.distanceKm) {
        return a.distanceKm - b.distanceKm;
      }
      if (a.distanceKm != null && b.distanceKm == null) return -1;
      if (a.distanceKm == null && b.distanceKm != null) return 1;
      return b._createdMs - a._createdMs;
    });

    return {
      success: true,
      canPickOrders: !hasActiveAssigned && !pendingConfirmation,
      pendingConfirmation,
      orders: orders.slice(0, 15).map(({ _createdMs, ...rest }) => rest),
    };
  }
);

exports.pickOrder = onCall(
  { enforceAppCheck: false, cors: true },
  async (request) => {
    const { uid, profile } = await requireCaregiver(request);
    const bookingId = request.data?.bookingId;
    if (!bookingId || typeof bookingId !== "string") {
      throw new HttpsError("invalid-argument", "bookingId required");
    }

    const db = getDb();
    const ref = db.collection("bookings").doc(bookingId);
    const nowMs = Date.now();
    const todayKey = toIstDateKey(new Date(nowMs));

    // Enforce single active/pending order per caregiver.
    const [assignedSnap, pendingSnap] = await Promise.all([
      db.collection("bookings").where("servicePersonnelId", "==", uid).get(),
      db.collection("bookings").where("pendingCaregiverId", "==", uid).get(),
    ]);
    const hasActive = assignedSnap.docs.some((d) =>
      CAREGIVER_ACTIVE_STATUSES.has(String((d.data() || {}).status || ""))
    );
    if (hasActive) {
      throw new HttpsError(
        "failed-precondition",
        "Complete your active visit before picking a new order."
      );
    }
    const hasPending = pendingSnap.docs.some((d) => {
      const data = d.data() || {};
      return data.status === "pending_user_confirmation" && isHoldActive(data, nowMs);
    });
    if (hasPending) {
      throw new HttpsError(
        "failed-precondition",
        "You already have an order waiting for user confirmation."
      );
    }

    let familyUserId = null;
    const expiresAtMs = nowMs + CONFIRMATION_HOLD_MS;

    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HttpsError("not-found", "Booking not found");
      const booking = snap.data() || {};
      if (booking.servicePersonnelId || booking.caregiverId) {
        throw new HttpsError("failed-precondition", "This order has already been assigned");
      }
      if (booking.status === "pending_user_confirmation" && isHoldActive(booking, nowMs)) {
        throw new HttpsError("failed-precondition", "Another caregiver is awaiting confirmation for this order");
      }
      const dateKey = pickOrderDateKey(booking);
      const effectiveStatus = booking.status === "pending_user_confirmation"
        ? (booking.preHoldStatus || "confirmed")
        : booking.status;
      if (!dateKey || dateKey < todayKey || !PICK_ORDER_STATUSES.has(effectiveStatus)) {
        throw new HttpsError("failed-precondition", "This order is no longer available");
      }

      const personnelSnap = await tx.get(db.collection("servicePersonnel").doc(uid));
      const personnel = personnelSnap.exists ? personnelSnap.data() || {} : {};
      familyUserId = booking.userId || null;

      const caregiverName = personnel.name || profile.name || profile.full_name || "Caregiver";
      const caregiverPhone = String(personnel.phone || profile.phone || "").trim() || "";
      const caregiverPhoto = String(personnel.photoUrl || personnel.photoURL || profile.photoUrl || "").trim();

      tx.update(ref, {
        preHoldStatus: effectiveStatus,
        status: "pending_user_confirmation",
        pendingCaregiverId: uid,
        pendingCaregiverSnapshot: {
          id: uid,
          name: caregiverName,
          phone: caregiverPhone,
          photoUrl: caregiverPhoto,
          city: String(personnel.city || profile.city || ""),
          experience: String(personnel.experience || ""),
          languages: String(personnel.languages || ""),
          rating: Number(personnel.rating || 0),
          visitsCompleted: Number(personnel.visitsCompleted || 0),
          isVerified: true,
        },
        pendingConfirmationRequestedAt: admin.firestore.FieldValue.serverTimestamp(),
        pendingConfirmationExpiresAt: admin.firestore.Timestamp.fromMillis(expiresAtMs),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    });

    if (familyUserId) {
      await sendPushNotification(
        familyUserId,
        "Caregiver ready to confirm",
        "A verified caregiver wants to accept your booking. Review their profile and confirm within 7 minutes.",
        "caregiver_confirmation_needed",
        { bookingId }
      ).catch(() => {});
    }

    return { success: true, bookingId, expiresAtMs };
  }
);

exports.confirmCaregiverAssignment = onCall(
  { enforceAppCheck: false, cors: true },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Login required");
    }
    const uid = request.auth.uid;
    const bookingId = String(request.data?.bookingId || "").trim();
    if (!bookingId) {
      throw new HttpsError("invalid-argument", "bookingId required");
    }

    const db = getDb();
    const ref = db.collection("bookings").doc(bookingId);
    const nowMs = Date.now();
    const todayKey = toIstDateKey(new Date(nowMs));
    let caregiverUid = null;

    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HttpsError("not-found", "Booking not found");
      const booking = snap.data() || {};
      if (booking.userId !== uid) {
        throw new HttpsError("permission-denied", "Only the booking owner can confirm");
      }
      if (booking.servicePersonnelId || booking.caregiverId) {
        throw new HttpsError("failed-precondition", "Caregiver already confirmed");
      }
      if (!booking.pendingCaregiverId || booking.status !== "pending_user_confirmation") {
        throw new HttpsError("failed-precondition", "No pending caregiver request to confirm");
      }
      if (!isHoldActive(booking, nowMs)) {
        throw new HttpsError("deadline-exceeded", "This 7-minute confirmation window has expired");
      }

      caregiverUid = booking.pendingCaregiverId;
      const cgSnap = booking.pendingCaregiverSnapshot || {};
      const dateKey = pickOrderDateKey(booking);

      const update = {
        servicePersonnelId: caregiverUid,
        caregiverId: caregiverUid,
        servicePersonnelName: cgSnap.name || "Caregiver",
        servicePersonnelPhone: cgSnap.phone || null,
        status: "confirmed",
        pendingCaregiverId: null,
        pendingCaregiverSnapshot: null,
        pendingConfirmationRequestedAt: null,
        pendingConfirmationExpiresAt: null,
        preHoldStatus: null,
        assignedAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      };

      if (dateKey === todayKey) {
        const otpSalt = crypto.randomBytes(16).toString("hex");
        update.startOtpHash = hashOtp(STATIC_OTP, bookingId, booking.userId, otpSalt);
        update.startOtpSalt = otpSalt;
        update.startOtpExpiresAt = admin.firestore.Timestamp.fromDate(
          otpExpiryForBooking(booking)
        );
        update.startOtpAttempts = 0;
        update.startOtpLastAttemptAt = null;
        update.startOtpGeneratedAt = admin.firestore.FieldValue.serverTimestamp();
      }
      tx.update(ref, update);
    });

    if (caregiverUid) {
      await sendPushNotification(
        caregiverUid,
        "Order confirmed by family!",
        "The family confirmed your assignment. Open the app to view the visit map and start.",
        "caregiver_assignment_confirmed",
        { bookingId }
      ).catch(() => {});
    }

    return { success: true, bookingId };
  }
);

exports.declineCaregiverAssignment = onCall(
  { enforceAppCheck: false, cors: true },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Login required");
    }
    const uid = request.auth.uid;
    const bookingId = String(request.data?.bookingId || "").trim();
    if (!bookingId) {
      throw new HttpsError("invalid-argument", "bookingId required");
    }

    const db = getDb();
    const ref = db.collection("bookings").doc(bookingId);
    let declinedCaregiverUid = null;
    let declinedByFamily = false;

    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HttpsError("not-found", "Booking not found");
      const booking = snap.data() || {};
      const isOwner = booking.userId === uid;
      const isPendingCaregiver = booking.pendingCaregiverId === uid;
      if (!isOwner && !isPendingCaregiver) {
        throw new HttpsError("permission-denied", "Not authorized to decline this request");
      }
      if (booking.status !== "pending_user_confirmation") {
        return;
      }
      declinedCaregiverUid = booking.pendingCaregiverId || null;
      declinedByFamily = isOwner;

      tx.update(ref, {
        status: booking.preHoldStatus || "confirmed",
        pendingCaregiverId: null,
        pendingCaregiverSnapshot: null,
        pendingConfirmationRequestedAt: null,
        pendingConfirmationExpiresAt: null,
        preHoldStatus: null,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    });

    if (declinedByFamily && declinedCaregiverUid) {
      await sendPushNotification(
        declinedCaregiverUid,
        "Order declined",
        "The family chose to wait for another caregiver. You can pick a new order now.",
        "caregiver_assignment_declined",
        { bookingId }
      ).catch(() => {});
    }

    return { success: true, bookingId };
  }
);

exports.cancelBooking = onCall(
  {
    enforceAppCheck: false,
    cors: true,
    secrets: [
      RAZORPAY_KEY_ID_LIVE,
      RAZORPAY_KEY_SECRET_LIVE,
      RAZORPAY_KEY_ID_TEST,
      RAZORPAY_KEY_SECRET_TEST,
    ],
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Authentication required.");
    }

    const { bookingId } = request.data || {};
    if (!bookingId || typeof bookingId !== "string") {
      throw new HttpsError("invalid-argument", "bookingId required");
    }

    try {
      return await processBookingCancellationWithRefund({
        request,
        bookingId,
        actorUid: request.auth.uid,
        isAdmin: false,
        cancelledBy: "user",
        refundReason: "user_cancellation",
        familyCancellationMessage: "Your booking was cancelled successfully.",
        caregiverCancellationMessage: "A scheduled booking was cancelled by the family.",
      });
    } catch (err) {
      if (err instanceof HttpsError) throw err;
      console.error("[cancelBooking] Error:", err);
      throw new HttpsError("internal", err.message || "Cancellation failed");
    }
  }
);

exports.generateStartOtp = onCall(
  {
    // Auth + booking ownership are enforced below; web clients do not run App Check.
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    try {
      if (!request.auth) {
        throw new HttpsError("unauthenticated", "Login required");
      }

      const bookingId = request.data?.bookingId;
      if (!bookingId || typeof bookingId !== "string") {
        throw new HttpsError("invalid-argument", "bookingId required");
      }

      const db = getDb();
      const bookingRef = db.collection("bookings").doc(bookingId);
      const bookingSnap = await bookingRef.get();

      if (!bookingSnap.exists) {
        throw new HttpsError("not-found", "Booking not found");
      }

      const booking = bookingSnap.data();
      if (!booking) {
        throw new HttpsError("not-found", "Booking not found");
      }

      if (booking.userId !== request.auth.uid) {
        throw new HttpsError(
          "permission-denied",
          "Only booking owner can generate start OTP"
        );
      }

      // Web bookings store the date in `preferred_date`; older Flutter bookings
      // use `date`.
      if (!isBookingDateTodayIst(booking.date || booking.preferred_date)) {
        throw new HttpsError(
          "failed-precondition",
          "Start code is available on the booking day only"
        );
      }

      // `new` is included for orders picked before this flow went live: they
      // already have a caregiver but were never moved to `confirmed`.
      if (!["new", "confirmed", "upcoming"].includes(booking.status)) {
        throw new HttpsError(
          "failed-precondition",
          "Booking must be assigned to generate a start code"
        );
      }

      const nowMs = Date.now();
      const lastGeneratedMs = toTimestampMillis(booking.startOtpGeneratedAt);
      const generateCooldownRemainingMs = OTP_GENERATE_COOLDOWN_MS - (nowMs - lastGeneratedMs);
      if (lastGeneratedMs > 0 && generateCooldownRemainingMs > 0) {
        throw new HttpsError(
          "resource-exhausted",
          `Please wait ${Math.ceil(generateCooldownRemainingMs / 1000)} seconds before regenerating OTP.`
        );
      }

      const otp = STATIC_OTP;
      const otpSalt = crypto.randomBytes(16).toString("hex");
      const otpHash = hashOtp(otp, bookingId, booking.userId, otpSalt);
      const expiresAt = otpExpiryForBooking(booking);

      await bookingRef.update({
        startOtpHash: otpHash,
        startOtpSalt: otpSalt,
        startOtpExpiresAt: admin.firestore.Timestamp.fromDate(expiresAt),
        startOtpAttempts: 0,
        startOtpLastAttemptAt: null,
        startOtpGeneratedAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      return {
        success: true,
        otp,
        expiresAt: expiresAt.toISOString(),
      };
    } catch (error) {
      if (error instanceof HttpsError) {
        throw error;
      }
      throw new HttpsError("internal", error?.message || "Failed to generate start OTP");
    }
  }
);

exports.verifyStartOtp = onCall(
  {
    // Auth + assigned-caregiver checks are enforced below.
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    try {
      if (!request.auth) {
        throw new HttpsError("unauthenticated", "Login required");
      }

      const bookingId = request.data?.bookingId;
      const otp = request.data?.otp;
      if (!bookingId || typeof bookingId !== "string" || !otp || typeof otp !== "string") {
        throw new HttpsError("invalid-argument", "bookingId and otp required");
      }

      const db = getDb();
      const bookingRef = db.collection("bookings").doc(bookingId);
      let bookingUserId = "";
      let bookingCaregiverId = "";

      await db.runTransaction(async (transaction) => {
        const bookingSnap = await transaction.get(bookingRef);
        if (!bookingSnap.exists) {
          throw new HttpsError("not-found", "Booking not found");
        }

        const booking = bookingSnap.data() || {};
        bookingUserId = String(booking.userId || "").trim();
        bookingCaregiverId = String(booking.servicePersonnelId || "").trim();

        if (bookingCaregiverId !== request.auth.uid) {
          throw new HttpsError("permission-denied", "Only assigned caregiver can verify start OTP");
        }

        if (!["new", "confirmed", "upcoming"].includes(booking.status)) {
          throw new HttpsError("failed-precondition", "Booking must be assigned to verify the start code");
        }

        if (!isBookingDateTodayIst(booking.date || booking.preferred_date)) {
          throw new HttpsError("failed-precondition", "Start code is valid on the booking day only");
        }

        const attempts = Number(booking.startOtpAttempts || 0);
        if (attempts >= OTP_MAX_ATTEMPTS) {
          throw new HttpsError("resource-exhausted", "Maximum attempts reached");
        }

        const nowMs = Date.now();
        const lastAttemptMs = toTimestampMillis(booking.startOtpLastAttemptAt);
        const verifyCooldownRemainingMs =
          OTP_VERIFY_ATTEMPT_COOLDOWN_MS - (nowMs - lastAttemptMs);
        if (lastAttemptMs > 0 && verifyCooldownRemainingMs > 0) {
          throw new HttpsError(
            "resource-exhausted",
            `Please wait ${Math.ceil(verifyCooldownRemainingMs / 1000)} seconds before retrying OTP.`
          );
        }

        const expiresAt = booking.startOtpExpiresAt;
        if (!expiresAt || typeof expiresAt.toDate !== "function" || expiresAt.toDate().getTime() < nowMs) {
          throw new HttpsError("deadline-exceeded", "Start code is valid on the booking day only.");
        }

        const otpSalt = String(booking.startOtpSalt || "").trim();
        const storedHash = String(booking.startOtpHash || "").trim();
        if (!otpSalt || !storedHash || !bookingUserId) {
          throw new HttpsError("failed-precondition", "Start code is not available for this visit.");
        }

        const inputHash = hashOtp(otp.trim(), bookingId, bookingUserId, otpSalt);
        if (!safeEqualHash(inputHash, storedHash)) {
          transaction.update(bookingRef, {
            startOtpAttempts: admin.firestore.FieldValue.increment(1),
            startOtpLastAttemptAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
          throw new HttpsError("invalid-argument", "Incorrect OTP");
        }

        // The completion code becomes active the moment the visit starts, so
        // the family panel can show it straight after its 15s refresh.
        const completionSalt = crypto.randomBytes(16).toString("hex");
        const completionHash = hashOtp(STATIC_OTP, bookingId, bookingUserId, completionSalt);

        transaction.update(bookingRef, {
          status: "in_progress",
          isVerifiedStart: true,
          startOtpHash: null,
          startOtpSalt: null,
          startOtpExpiresAt: null,
          startOtpAttempts: 0,
          startOtpLastAttemptAt: null,
          startOtpGeneratedAt: null,
          completionOtpHash: completionHash,
          completionOtpSalt: completionSalt,
          completionOtpExpiresAt: admin.firestore.Timestamp.fromDate(
            otpExpiryForBooking(booking)
          ),
          completionOtpAttempts: 0,
          completionOtpLastAttemptAt: null,
          completionOtpGeneratedAt: admin.firestore.FieldValue.serverTimestamp(),
          serviceStartedAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      });

      if (bookingUserId) {
        await sendPushNotification(
          bookingUserId,
          "Service Started",
          "Your caregiver verified the start OTP and started the service.",
          "service_started",
          bookingId
        );
      }

      if (bookingCaregiverId) {
        await sendPushNotification(
          bookingCaregiverId,
          "Service Started",
          "Start OTP verified. Service is now in progress.",
          "service_started",
          bookingId
        );
      }

      return { success: true };
    } catch (error) {
      if (error instanceof HttpsError) {
        throw error;
      }
      throw new HttpsError("internal", error?.message || "Failed to verify start OTP");
    }
  }
);

exports.generateCompletionOtp = onCall(
  {
    // Auth + booking ownership are enforced below; web clients do not run App Check.
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    try {
      if (!request.auth) {
        throw new HttpsError("unauthenticated", "Login required");
      }

      const bookingId = request.data?.bookingId;
      if (!bookingId || typeof bookingId !== "string") {
        throw new HttpsError("invalid-argument", "bookingId required");
      }

      const db = getDb();
      const bookingRef = db.collection("bookings").doc(bookingId);
      const bookingSnap = await bookingRef.get();

      if (!bookingSnap.exists) {
        throw new HttpsError("not-found", "Booking not found");
      }

      const booking = bookingSnap.data();
      if (!booking) {
        throw new HttpsError("not-found", "Booking not found");
      }

      if (booking.userId !== request.auth.uid) {
        throw new HttpsError("permission-denied", "Only booking owner can generate completion OTP");
      }

      if (booking.status !== "in_progress" && booking.status !== "completion_requested") {
        throw new HttpsError("failed-precondition", "Service must be in progress");
      }

      // Completion codes are shown only while the visit is happening, i.e. on
      // the reserved service day in IST.
      if (!isBookingDateTodayIst(booking.date || booking.preferred_date)) {
        throw new HttpsError("failed-precondition", "Completion code is available on the booking day only");
      }

      const nowMs = Date.now();
      const lastGeneratedMs = toTimestampMillis(booking.completionOtpGeneratedAt);
      const generateCooldownRemainingMs = OTP_GENERATE_COOLDOWN_MS - (nowMs - lastGeneratedMs);
      if (lastGeneratedMs > 0 && generateCooldownRemainingMs > 0) {
        throw new HttpsError(
          "resource-exhausted",
          `Please wait ${Math.ceil(generateCooldownRemainingMs / 1000)} seconds before regenerating OTP.`
        );
      }

      const otp = STATIC_OTP;
      const otpSalt = crypto.randomBytes(16).toString("hex");
      const otpHash = hashOtp(otp, bookingId, booking.userId, otpSalt);
      const expiresAt = otpExpiryForBooking(booking);

      await bookingRef.update({
        completionOtpHash: otpHash,
        completionOtpSalt: otpSalt,
        completionOtpExpiresAt: admin.firestore.Timestamp.fromDate(expiresAt),
        completionOtpAttempts: 0,
        completionOtpLastAttemptAt: null,
        completionOtpGeneratedAt: admin.firestore.FieldValue.serverTimestamp(),
        status: "completion_requested",
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      if (booking.userId) {
        await sendPushNotification(
          booking.userId,
          "Service Completion Requested",
          "Completion OTP generated. Share it with your caregiver when service ends.",
          "completion_requested",
          bookingId
        );
      }

      if (booking.servicePersonnelId) {
        await sendPushNotification(
          booking.servicePersonnelId,
          "Completion OTP Ready",
          "Family generated completion OTP. Ask them for the code to complete service.",
          "completion_requested",
          bookingId
        );
      }

      return {
        success: true,
        otp,
        expiresAt: expiresAt.toISOString(),
      };
    } catch (error) {
      if (error instanceof HttpsError) {
        throw error;
      }
      throw new HttpsError("internal", error?.message || "Failed to generate completion OTP");
    }
  }
);

exports.verifyCompletionOtp = onCall(
  {
    // Auth + assigned-caregiver checks are enforced below.
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    try {
      if (!request.auth) {
        throw new HttpsError("unauthenticated", "Login required");
      }

      const bookingId = request.data?.bookingId;
      const otp = request.data?.otp;
      if (!bookingId || typeof bookingId !== "string" || !otp || typeof otp !== "string") {
        throw new HttpsError("invalid-argument", "bookingId and otp required");
      }

      const db = getDb();
      const bookingRef = db.collection("bookings").doc(bookingId);
      let bookingUserId = "";
      let bookingCaregiverId = "";

      const [taxConfig, payoutConfig, configuredFeePercent] = await Promise.all([
        getTaxConfig(db),
        getPayoutConfig(db),
        getConfiguredPlatformFeePercent(db),
      ]);

      await db.runTransaction(async (transaction) => {
        const bookingSnap = await transaction.get(bookingRef);
        if (!bookingSnap.exists) {
          throw new HttpsError("not-found", "Booking not found");
        }

        const booking = bookingSnap.data() || {};
        bookingUserId = String(booking.userId || "").trim();
        bookingCaregiverId = String(booking.servicePersonnelId || "").trim();

        if (bookingCaregiverId !== request.auth.uid) {
          throw new HttpsError("permission-denied", "Only assigned caregiver can verify completion OTP");
        }

        if (booking.status !== "in_progress" && booking.status !== "completion_requested") {
          throw new HttpsError("failed-precondition", "Service must be in progress");
        }

        if (!isBookingDateTodayIst(booking.date || booking.preferred_date)) {
          throw new HttpsError("failed-precondition", "Completion code is valid on the booking day only");
        }

        const attempts = Number(booking.completionOtpAttempts || 0);
        if (attempts >= OTP_MAX_ATTEMPTS) {
          throw new HttpsError("resource-exhausted", "Maximum attempts reached");
        }

        const nowMs = Date.now();
        const lastAttemptMs = toTimestampMillis(booking.completionOtpLastAttemptAt);
        const verifyCooldownRemainingMs =
          OTP_VERIFY_ATTEMPT_COOLDOWN_MS - (nowMs - lastAttemptMs);
        if (lastAttemptMs > 0 && verifyCooldownRemainingMs > 0) {
          throw new HttpsError(
            "resource-exhausted",
            `Please wait ${Math.ceil(verifyCooldownRemainingMs / 1000)} seconds before retrying OTP.`
          );
        }

        const expiresAt = booking.completionOtpExpiresAt;
        if (!expiresAt || typeof expiresAt.toDate !== "function" || expiresAt.toDate().getTime() < nowMs) {
          throw new HttpsError("deadline-exceeded", "Completion code is valid on the booking day only.");
        }

        const otpSalt = String(booking.completionOtpSalt || "").trim();
        const storedHash = String(booking.completionOtpHash || "").trim();
        if (!otpSalt || !storedHash || !bookingUserId) {
          throw new HttpsError("failed-precondition", "Completion code is not available for this visit.");
        }

        const inputHash = hashOtp(otp.trim(), bookingId, bookingUserId, otpSalt);
        if (!safeEqualHash(inputHash, storedHash)) {
          transaction.update(bookingRef, {
            completionOtpAttempts: admin.firestore.FieldValue.increment(1),
            completionOtpLastAttemptAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
          throw new HttpsError("invalid-argument", "Incorrect OTP");
        }

        let txSnap = null;
        if (booking.transactionId && typeof booking.transactionId === "string" && booking.transactionId.trim()) {
          txSnap = await transaction.get(db.collection("transactions").doc(booking.transactionId.trim()));
        }

        let personnelSnap = null;
        if (bookingCaregiverId) {
          personnelSnap = await transaction.get(db.collection("servicePersonnel").doc(bookingCaregiverId));
        }

        let earningsDataToPost = null;
        let earningsSkippedReason = null;

        if (booking.earningsPosted === true) {
          console.log(`Earnings already posted for booking ${bookingId}`);
        } else {
          try {
            if (!bookingCaregiverId) {
              earningsSkippedReason = "no_caregiver";
            } else if (!txSnap || !txSnap.exists) {
              earningsSkippedReason = "no_transaction";
            } else {
              const txData = txSnap.data() || {};
              const paymentStatus = String(txData.paymentStatus || txData.status || "").toLowerCase().trim();
              if (!["paid", "captured", "success"].includes(paymentStatus)) {
                earningsSkippedReason = "not_paid";
              } else {
                const rawAmount = Number(txData.amount);
                const unitIsCertain =
                  Number(txData.schemaVersion) >= 1 ||
                  Boolean(normalizeId(txData.providerOrderId));
                if (!unitIsCertain) {
                  earningsSkippedReason = "ambiguous_amount_unit";
                } else if (!Number.isInteger(rawAmount) || rawAmount <= 0) {
                  earningsSkippedReason = "invalid_amount";
                } else {
                  const grossPaise = rawAmount;
                  const feePercent = resolveFeePercent(txData.platformFeePercent, configuredFeePercent);
                  const fy = getFinancialYear(new Date());
                  const personnelData = personnelSnap && personnelSnap.exists ? personnelSnap.data() : null;
                  const cumulativeGrossPaise = Number(personnelData?.fyGrossPaise?.[fy] || 0);
                  const hasPan = personnelData?.panVerified === true;
                  const tdsPercent = resolveEffectiveTdsPercent({
                    cumulativeGrossPaise,
                    grossPaise,
                    hasPan,
                    config: taxConfig,
                  });
                  const split = computeBookingSplit({ grossPaise, feePercent, tdsPercent });
                  const availableAtMs = resolveAvailableAt(Date.now(), payoutConfig.holdbackDays);

                  earningsDataToPost = {
                    grossPaise,
                    feePercent,
                    tdsPercent,
                    split,
                    fy,
                    availableAtMs,
                  };
                }
              }
            }
          } catch (err) {
            console.error(`[earnings] Unexpected error computing earnings for booking ${bookingId}:`, err);
            earningsDataToPost = null;
            if (!earningsSkippedReason) {
              earningsSkippedReason = "computation_error";
            }
          }
        }

        const completionPayload = {
          status: "completed",
          isVerifiedComplete: true,
          completionOtpHash: null,
          completionOtpSalt: null,
          completionOtpExpiresAt: null,
          completionOtpAttempts: 0,
          completionOtpLastAttemptAt: null,
          completionOtpGeneratedAt: null,
          serviceCompletedAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        };

        if (earningsDataToPost) {
          const earningsRef = db.collection("earnings").doc();
          const { split, fy, availableAtMs } = earningsDataToPost;

          completionPayload.earningsPosted = true;
          completionPayload.earningsId = earningsRef.id;
          completionPayload.platformFeePaise = split.feePaise;
          completionPayload.tdsPaise = split.tdsPaise;
          completionPayload.caregiverEarningPaise = split.netPaise;
          completionPayload.platformFeePercent = split.feePercent;
          completionPayload.tdsPercent = split.tdsPercent;

          transaction.set(earningsRef, {
            earningId: earningsRef.id,
            caregiverId: bookingCaregiverId,
            bookingId: bookingId,
            transactionId: booking.transactionId || null,
            grossPaise: split.grossPaise,
            feePaise: split.feePaise,
            feePercent: split.feePercent,
            tdsPaise: split.tdsPaise,
            tdsPercent: split.tdsPercent,
            netPaise: split.netPaise,
            financialYear: fy,
            status: "held",
            availableAt: admin.firestore.Timestamp.fromMillis(availableAtMs),
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            schemaVersion: EARNINGS_SCHEMA_VERSION,
          });

          transaction.set(
            db.collection("servicePersonnel").doc(bookingCaregiverId),
            {
              heldPaise: admin.firestore.FieldValue.increment(split.netPaise),
              lifetimeEarnedPaise: admin.firestore.FieldValue.increment(split.netPaise),
              fyGrossPaise: {
                [fy]: admin.firestore.FieldValue.increment(split.grossPaise),
              },
              visitsCompleted: admin.firestore.FieldValue.increment(1),
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        } else {
          if (booking.earningsPosted !== true) {
            completionPayload.earningsPosted = false;
            completionPayload.earningsSkippedReason = earningsSkippedReason || "no_transaction";
          }
          if (bookingCaregiverId) {
            transaction.set(
              db.collection("servicePersonnel").doc(bookingCaregiverId),
              {
                visitsCompleted: admin.firestore.FieldValue.increment(1),
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
          }
        }

        transaction.update(bookingRef, completionPayload);
      });

      await Promise.all([
        bookingUserId
          ? sendPushNotification(
            bookingUserId,
            "Service Completed",
            "Your care session is complete.",
            "service_completed",
            bookingId
          )
          : Promise.resolve(),
        bookingCaregiverId
          ? sendPushNotification(
            bookingCaregiverId,
            "Session Completed",
            "Session marked complete.",
            "service_completed",
            bookingId
          )
          : Promise.resolve(),
      ]);

      return { success: true };
    } catch (error) {
      if (error instanceof HttpsError) {
        throw error;
      }
      throw new HttpsError("internal", error?.message || "Failed to verify completion OTP");
    }
  }
);

exports.submitBookingReview = onCall(
  {
    // Auth + booking ownership are enforced below; web clients do not run App Check.
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    try {
      if (!request.auth) {
        throw new HttpsError("unauthenticated", "Login required");
      }

      const bookingId = request.data?.bookingId;
      const ratingRaw = request.data?.rating;
      const commentRaw = request.data?.comment;

      if (!bookingId || typeof bookingId !== "string") {
        throw new HttpsError("invalid-argument", "bookingId required");
      }

      const rating = Number(ratingRaw);
      if (!Number.isFinite(rating) || rating < 1 || rating > 5) {
        throw new HttpsError("invalid-argument", "rating must be between 1 and 5");
      }

      const comment = clampWords(commentRaw, 25);

      const db = getDb();
      const bookingRef = db.collection("bookings").doc(bookingId);
      const bookingSnap = await bookingRef.get();

      if (!bookingSnap.exists) {
        throw new HttpsError("not-found", "Booking not found");
      }

      const booking = bookingSnap.data() || {};
      if (booking.userId !== request.auth.uid) {
        throw new HttpsError("permission-denied", "Only booking owner can submit review");
      }

      if (booking.status !== "completed") {
        throw new HttpsError("failed-precondition", "Review can be submitted after completion");
      }

      const personnelId = booking.servicePersonnelId;
      if (!personnelId || typeof personnelId !== "string") {
        throw new HttpsError("failed-precondition", "No caregiver linked to booking");
      }

      let reviewerName = booking.userName || "User";
      if (request.auth.uid) {
        const userSnap = await db.collection("users").doc(request.auth.uid).get();
        if (userSnap.exists) {
          const userData = userSnap.data() || {};
          if (typeof userData.name === "string" && userData.name.trim()) {
            reviewerName = userData.name.trim();
          }
        }
      }

      const personnelRef = db.collection("servicePersonnel").doc(personnelId);

      const isUpdated = await db.runTransaction(async (tx) => {
        const personnelSnap = await tx.get(personnelRef);
        if (!personnelSnap.exists) {
          throw new HttpsError("not-found", "Caregiver profile not found");
        }

        const personnel = personnelSnap.data() || {};
        const existingReviewsRaw = Array.isArray(personnel.reviews) ? personnel.reviews : [];
        const existingReviews = existingReviewsRaw.filter((r) => r && typeof r === "object");

        const existingIndex = existingReviews.findIndex(
          (r) => r.bookingId === bookingId && r.userId === request.auth.uid
        );

        const existingCreatedAt =
          existingIndex >= 0 && existingReviews[existingIndex]?.createdAt
            ? existingReviews[existingIndex].createdAt
            : admin.firestore.Timestamp.now();

        const review = {
          rating,
          comment,
          userId: request.auth.uid,
          userName: reviewerName,
          bookingId,
          createdAt: existingCreatedAt,
          updatedAt: admin.firestore.Timestamp.now(),
        };

        const nextReviews =
          existingIndex >= 0
            ? existingReviews.map((r, idx) => (idx === existingIndex ? review : r))
            : [...existingReviews, review];

        const ratingSum = nextReviews.reduce(
          (sum, r) => sum + Number(r.rating || 0),
          0
        );
        const nextAverage = nextReviews.length > 0 ? ratingSum / nextReviews.length : 0;

        tx.update(personnelRef, {
          reviews: nextReviews,
          rating: Number(nextAverage.toFixed(2)),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });

        // Mark the booking so the family UI stops offering the review form
        // after a reload. The review itself is stored on the caregiver profile.
        tx.update(bookingRef, {
          reviewSubmitted: true,
          reviewRating: rating,
          reviewComment: comment,
          reviewedAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });

        return existingIndex >= 0;
      });

      return { success: true, updated: isUpdated };
    } catch (error) {
      if (error instanceof HttpsError) {
        throw error;
      }
      throw new HttpsError("internal", error?.message || "Failed to submit review");
    }
  }
);

exports.assignRandomCaregiver = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Login required");
    }

    const bookingId = request.data?.bookingId;
    if (!bookingId || typeof bookingId !== "string") {
      throw new HttpsError("invalid-argument", "bookingId required");
    }

    const db = getDb();
    const bookingRef = db.collection("bookings").doc(bookingId);
    const bookingSnap = await bookingRef.get();
    if (!bookingSnap.exists) {
      throw new HttpsError("not-found", "Booking not found");
    }

    const booking = bookingSnap.data() || {};
    if (booking.userId !== request.auth.uid && !(await hasStrictAdminSession(request))) {
      throw new HttpsError("permission-denied", "Not authorized for this booking");
    }

    if (booking.servicePersonnelId) {
      return { success: true, caregiverId: booking.servicePersonnelId, alreadyAssigned: true };
    }

    const caregiversSnap = await db
      .collection("servicePersonnel")
      .where("isActive", "==", true)
      .limit(200)
      .get();

    const caregiverIds = caregiversSnap.docs.map((doc) => doc.id);
    const userRefs = caregiverIds.map((id) => db.collection("users").doc(id));
    const userSnaps = userRefs.length > 0 ? await db.getAll(...userRefs) : [];
    const userMap = new Map();
    for (const snap of userSnaps) {
      if (snap.exists) {
        userMap.set(snap.id, snap.data() || {});
      }
    }

    const bookingDateTs = booking.date;
    const bookingDate = bookingDateTs?.toDate ? bookingDateTs.toDate() : null;
    const bookingDateStr = bookingDate
      ? `${bookingDate.getUTCFullYear()}-${String(bookingDate.getUTCMonth() + 1).padStart(2, "0")}-${String(bookingDate.getUTCDate()).padStart(2, "0")}`
      : null;

    const nowIst = new Date(Date.now() + (5.5 * 60 * 60 * 1000));
    const todayIstStr = `${nowIst.getUTCFullYear()}-${String(nowIst.getUTCMonth() + 1).padStart(2, "0")}-${String(nowIst.getUTCDate()).padStart(2, "0")}`;

    const candidates = caregiversSnap.docs
      .map((doc) => {
        const personnel = doc.data() || {};
        const user = userMap.get(doc.id) || {};

        const unavailableDates = Array.isArray(personnel.unavailableDates)
          ? personnel.unavailableDates
          : (Array.isArray(user.unavailableDates) ? user.unavailableDates : []);

        const unavailableWeekdays = Array.isArray(personnel.unavailableWeekdays)
          ? personnel.unavailableWeekdays
          : (Array.isArray(user.unavailableWeekdays) ? user.unavailableWeekdays : []);

        const overrideDate = typeof personnel.isAvailableOverrideDate === "string"
          ? personnel.isAvailableOverrideDate
          : (typeof user.isAvailableOverrideDate === "string" ? user.isAvailableOverrideDate : null);

        const isAvailable = typeof personnel.isAvailable === "boolean"
          ? personnel.isAvailable
          : (typeof user.isAvailable === "boolean" ? user.isAvailable : true);

        const isProfileComplete = Boolean(String(personnel.name || "").trim()) &&
          Boolean(String(personnel.phone || "").trim()) &&
          Boolean(String(personnel.city || "").trim()) &&
          Boolean(String(personnel.state || "").trim()) &&
          Array.isArray(personnel.specialties) &&
          personnel.specialties.length > 0;

        return {
          ...personnel,
          id: doc.id,
          _user: user,
          unavailableDates,
          unavailableWeekdays,
          isAvailableOverrideDate: overrideDate,
          isAvailable,
          isProfileComplete,
        };
      })
      .filter((cg) => {
        if (!cg.isActive || !cg.isAvailable || !cg.isProfileComplete) {
          return false;
        }

        // Scheduled-deletion caregivers are never auto-assigned (this path
        // queries only isActive, so the flag must be checked in memory).
        if (isPendingDeletion(cg)) {
          return false;
        }

        // Never auto-assign to an unvetted account (see isAdminApproved).
        if (!isAdminApproved(cg, cg._user)) {
          return false;
        }

        const overrideDate = cg.isAvailableOverrideDate;
        const isHardUnavailable = cg.isAvailable === false && !overrideDate;
        const isTemporarilyUnavailableToday =
          cg.isAvailable === false && overrideDate === todayIstStr;

        if (isHardUnavailable) return false;
        if (isTemporarilyUnavailableToday && bookingDateStr === todayIstStr) {
          return false;
        }
        const unavailableDates = cg.unavailableDates;
        const unavailableWeekdays = cg.unavailableWeekdays;
        const weekday = bookingDate ? bookingDate.getUTCDay() : null;

        if (bookingDateStr && unavailableDates.includes(bookingDateStr)) return false;
        if (weekday !== null && unavailableWeekdays.includes(weekday)) return false;
        return true;
      });

    if (candidates.length === 0) {
      throw new HttpsError("failed-precondition", "No available caregivers");
    }

    const randomIndex = Math.floor(Math.random() * candidates.length);
    const selected = candidates[randomIndex];

    await bookingRef.update({
      servicePersonnelId: selected.id,
      servicePersonnelName: selected.name || selected._user?.name || "",
      caregiverName: selected.name || selected._user?.name || "",
      assignedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    if (selected.id) {
      await sendPushNotification(
        selected.id,
        "New Booking Assigned",
        "You have been assigned a new booking.",
        "booking_assigned",
        bookingId
      );
    }

    return {
      success: true,
      caregiverId: selected.id,
      caregiverName: selected.name || selected._user?.name || "",
    };
  }
);

exports.getAvailableCaregivers = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Login required");
    }

    const dateStr = String(request.data?.date || "").trim();
    if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      throw new HttpsError("invalid-argument", "date must be YYYY-MM-DD");
    }

    const selectedDate = new Date(`${dateStr}T00:00:00.000Z`);
    if (Number.isNaN(selectedDate.getTime())) {
      throw new HttpsError("invalid-argument", "Invalid date");
    }
    const weekday = selectedDate.getUTCDay();

    const db = getDb();
    const caregiversSnap = await db
      .collection("servicePersonnel")
      .where("isActive", "==", true)
      .where("isAvailable", "==", true)
      .limit(300)
      .get();

    const caregiverIds = caregiversSnap.docs.map((doc) => doc.id);
    const userRefs = caregiverIds.map((id) => db.collection("users").doc(id));
    const userSnaps = userRefs.length > 0 ? await db.getAll(...userRefs) : [];
    const userMap = new Map();
    for (const snap of userSnaps) {
      if (snap.exists) {
        userMap.set(snap.id, snap.data() || {});
      }
    }

    const caregivers = caregiversSnap.docs
      .map((doc) => {
        const personnel = doc.data() || {};
        const user = userMap.get(doc.id) || {};

        const unavailableDates = Array.isArray(personnel.unavailableDates)
          ? personnel.unavailableDates
          : (Array.isArray(user.unavailableDates) ? user.unavailableDates : []);

        const unavailableWeekdays = Array.isArray(personnel.unavailableWeekdays)
          ? personnel.unavailableWeekdays
          : (Array.isArray(user.unavailableWeekdays) ? user.unavailableWeekdays : []);

        const isProfileComplete = Boolean(String(personnel.name || "").trim()) &&
          Boolean(String(personnel.phone || "").trim()) &&
          Boolean(String(personnel.city || "").trim()) &&
          Boolean(String(personnel.state || "").trim()) &&
          Array.isArray(personnel.specialties) &&
          personnel.specialties.length > 0;

        return {
          ...personnel,
          id: doc.id,
          _user: user,
          unavailableDates,
          unavailableWeekdays,
          isProfileComplete,
        };
      })
      .filter((cg) => {
        if (!cg.isProfileComplete) {
          return false;
        }

        // Scheduled-deletion caregivers are excluded even if the availability
        // flag was somehow flipped back on.
        if (isPendingDeletion(cg)) {
          return false;
        }

        // Only KYC-vetted caregivers are offered to families.
        if (!isAdminApproved(cg, cg._user)) {
          return false;
        }

        return !cg.unavailableDates.includes(dateStr) &&
          !cg.unavailableWeekdays.includes(weekday);
      });

    // Optional proximity filter - same semantics as getSlotAvailability.
    const reqLat = Number(request.data?.latitude);
    const reqLng = Number(request.data?.longitude);
    let radiusKm = null;
    const geoOrigin = isValidCoordinatePair(reqLat, reqLng)
      ? { lat: reqLat, lng: reqLng }
      : null;

    let cards = caregivers.map((cg) => ({
      id: cg.id,
      name: cg.name || cg._user?.name || "",
      rating: Number(cg.rating || 0),
      photoUrl: cg.imageUrl || cg.profileImage || cg._user?.profileImage || null,
      experience: cg.experience || cg.experienceYears || null,
    }));

    if (geoOrigin) {
      radiusKm = await getMatchingRadiusKm(db);
      const candidateDocs = caregivers.map((cg) => ({
        ...cg,
        ...(cg._user || {}),
        id: cg.id,
      }));
      const locMap = await loadCaregiverLocationMap(
        db,
        cards.map((c) => c.id),
        candidateDocs
      );
      const withDistance = [];
      for (const card of cards) {
        const loc = locMap.get(card.id);
        if (!loc) continue; // no pin -> not matchable by radius
        const km = haversineKm(geoOrigin.lat, geoOrigin.lng, loc.latitude, loc.longitude);
        if (km <= radiusKm) {
          withDistance.push({
            ...card,
            distanceKm: roundDistanceKm(km),
            area: loc.areaLabel || "",
          });
        }
      }
      withDistance.sort((a, b) => a.distanceKm - b.distanceKm);
      cards = withDistance;
    }

    return { success: true, caregivers: cards, radiusKm };
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// listNearbyCaregivers
//
// Powers the /caregivers browse page. Replaces the previous client-side scan
// that fetched every servicePersonnel doc directly (including home address
// fields) into the app. Response is sanitized: sanitized profile card +
// distanceKm only - never coordinates or address strings.
// ─────────────────────────────────────────────────────────────────────────────
exports.listNearbyCaregivers = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Login required");
    }

    const reqLat = Number(request.data?.latitude);
    const reqLng = Number(request.data?.longitude);
    if (!isValidCoordinatePair(reqLat, reqLng)) {
      throw new HttpsError("invalid-argument", "latitude/longitude required");
    }

    const db = getDb();
    const configuredRadius = await getMatchingRadiusKm(db);
    const requestedRadius = Number(request.data?.radiusKm);
    const radiusKm =
      Number.isFinite(requestedRadius) && requestedRadius > 0
        ? Math.min(25, requestedRadius)
        : configuredRadius;

    const nowIst = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
    const todayIstStr = istDateString(nowIst);

    const personnelSnap = await db
      .collection("servicePersonnel")
      .where("isActive", "==", true)
      .where("isAvailable", "==", true)
      .limit(300)
      .get();

    const caregiverIds = personnelSnap.docs.map((doc) => doc.id);
    const userRefs = caregiverIds.map((id) => db.collection("users").doc(id));
    const userSnaps = userRefs.length > 0 ? await db.getAll(...userRefs) : [];
    const userMap = new Map();
    for (const snap of userSnaps) {
      if (snap.exists) userMap.set(snap.id, snap.data() || {});
    }

    const candidates = [];
    for (const doc of personnelSnap.docs) {
      const personnel = { ...doc.data(), id: doc.id };
      const user = userMap.get(doc.id) || {};
      if (!isAdminApproved(personnel, user)) continue;
      if (isPendingDeletion(personnel)) continue;
      // Fix: this used the non-existent field "unavailableOverrideDate" so the
      // today-only override never excluded anyone here; the real field is
      // isAvailableOverrideDate (see isEligibleCaregiverDoc in caregiver_pool).
      if (typeof personnel.isAvailableOverrideDate === "string" &&
          personnel.isAvailableOverrideDate === todayIstStr) continue;
      const isProfileComplete =
        Boolean(String(personnel.name || "").trim()) &&
        Boolean(String(personnel.city || "").trim()) &&
        Array.isArray(personnel.specialties) &&
        personnel.specialties.length > 0;
      if (!isProfileComplete) continue;
      candidates.push({
        id: doc.id,
        name: personnel.name || user.name || "",
        rating: Number(personnel.rating || 0),
        photoUrl: personnel.imageUrl || personnel.profileImage || user.profileImage || null,
        experienceYears: personnel.experienceYears ?? personnel.experience ?? null,
        specialties: Array.isArray(personnel.specialties) ? personnel.specialties.slice(0, 6) : [],
      });
    }

    const candidateDocs = personnelSnap.docs.map((doc) => {
      const p = doc.data() || {};
      const u = userMap.get(doc.id) || {};
      return { ...p, ...u, id: doc.id };
    });
    const locMap = await loadCaregiverLocationMap(
      db,
      candidates.map((c) => c.id),
      candidateDocs
    );
    const limit = Math.min(50, Math.max(1, Number(request.data?.limit) || 20));
    const caregivers = [];
    for (const card of candidates) {
      const loc = locMap.get(card.id);
      if (!loc) continue; // no pin -> invisible to proximity browsing
      const km = haversineKm(reqLat, reqLng, loc.latitude, loc.longitude);
      if (km > radiusKm) continue;
      caregivers.push({
        ...card,
        distanceKm: roundDistanceKm(km),
        area: loc.areaLabel || "",
      });
      if (caregivers.length >= limit) break;
    }
    caregivers.sort((a, b) => a.distanceKm - b.distanceKm);

    return { success: true, caregivers, radiusKm };
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Server-side slot availability
//
// The family app previously computed slot counts by fetching EVERY booking of
// the day directly from the client (enabled by a blanket family-read rule that
// also let any family account read strangers' bookings). This callable moves
// that computation server-side so the blanket rule can be removed without
// changing the slot-picker UX. Math mirrors the previous Dart implementation
// in slot_availability_provider.dart (IST day windows, 45-min booking cutoff,
// 30-min cooldown, overlap counting) so behavior is preserved.
// ─────────────────────────────────────────────────────────────────────────────


exports.getSlotAvailability = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Login required");
    }

    const dateStr = String(request.data?.date || "").trim();
    if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      throw new HttpsError("invalid-argument", "date must be YYYY-MM-DD");
    }

    const durationMinutes = Number(request.data?.durationMinutes);
    if (!Number.isFinite(durationMinutes) || durationMinutes <= 0 || durationMinutes > 1440) {
      throw new HttpsError("invalid-argument", "durationMinutes must be 1..1440");
    }
    const durationMs = durationMinutes * 60 * 1000;

    const excludeBookingId =
      typeof request.data?.excludeBookingId === "string"
        ? request.data.excludeBookingId.trim()
        : "";
    const focusTimeRaw = request.data?.time;
    const hasFocusTime =
      typeof focusTimeRaw === "string" && /^\d{2}:\d{2}$/.test(focusTimeRaw);

    // Optional proximity filter: when the client supplies valid coordinates,
    // the candidate pool is restricted to caregivers pinned within
    // config/matching.matchingRadiusKm of that point. Absent/invalid coords
    // keep the unfiltered legacy behavior so older clients keep working.
    const reqLat = Number(request.data?.latitude);
    const reqLng = Number(request.data?.longitude);
    const geoOrigin = isValidCoordinatePair(reqLat, reqLng)
      ? { lat: reqLat, lng: reqLng }
      : null;

    const weekday = new Date(`${dateStr}T00:00:00.000Z`).getUTCDay();

    // IST calendar-day window for the requested date.
    const windowStart = new Date(`${dateStr}T00:00:00+05:30`).getTime();
    const windowEnd = windowStart + 24 * 60 * 60 * 1000;

    const nowIst = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
    const todayIstStr = istDateString(nowIst);
    const isTodayInIst = todayIstStr === dateStr;

    // Same cutoff as the client: first slot starting after now+45min (IST),
    // ceiled to the hour.
    let cutoffHour = 0;
    if (isTodayInIst) {
      const minutesIntoDay =
        nowIst.getUTCHours() * 60 + nowIst.getUTCMinutes() + 45;
      cutoffHour = Math.ceil(minutesIntoDay / 60);
      if (cutoffHour > 23) cutoffHour = 24;
    }

    const visibleSlots = K_DAY_SLOTS.filter((timeStr) => {
      if (!isTodayInIst) return true;
      if (cutoffHour >= 24) return false;
      return parseInt(timeStr.split(":")[0], 10) >= cutoffHour;
    });

    const db = getDb();
    const [personnelSnap, bookingsSnap] = await Promise.all([
      db
        .collection("servicePersonnel")
        .where("isActive", "==", true)
        .where("isAvailable", "==", true)
        .limit(300)
        .get(),
      db
        .collection("bookings")
        .where("date", ">=", new Date(windowStart))
        .where("date", "<", new Date(windowEnd))
        .select("status", "startTime", "endTime", "servicePersonnelId", "caregiverId")
        .get(),
    ]);

    // Vetting lives on the users doc (kyc / verificationStatus) - fetch those
    // for the candidate pool the same way getAvailableCaregivers does.
    const caregiverIds = personnelSnap.docs.map((doc) => doc.id);
    const userRefs = caregiverIds.map((id) => db.collection("users").doc(id));
    const userSnaps = userRefs.length > 0 ? await db.getAll(...userRefs) : [];
    const userMap = new Map();
    for (const snap of userSnaps) {
      if (snap.exists) userMap.set(snap.id, snap.data() || {});
    }

    const eligible = [];
    for (const doc of personnelSnap.docs) {
      const personnel = { ...doc.data(), id: doc.id };
      const user = userMap.get(doc.id) || {};
      if (!isAdminApproved(personnel, user)) continue;
      if (!isEligibleCaregiverDoc(personnel, user, dateStr, weekday, todayIstStr)) continue;
      eligible.push({
        id: doc.id,
        name: personnel.name || user.name || "",
        rating: Number(personnel.rating || 0),
        photoUrl: personnel.imageUrl || personnel.profileImage || user.profileImage || null,
        experience: personnel.experience ?? personnel.experienceYears ?? null,
      });
    }

    let pool = eligible;

    const totalCaregiversAllZones = pool.length;
    let radiusKm = null;

    if (geoOrigin) {
      radiusKm = await getMatchingRadiusKm(db);
      const candidateDocs = pool.map((c) => {
        const p = personnelSnap.docs.find((d) => d.id === c.id)?.data() || {};
        const u = userMap.get(c.id) || {};
        return { ...p, ...u, ...c, id: c.id };
      });
      const locMap = await loadCaregiverLocationMap(
        db,
        pool.map((c) => c.id),
        candidateDocs
      );
      for (const card of pool) {
        const loc = locMap.get(card.id);
        if (!loc) continue; // no pin -> not matchable by radius
        const km = haversineKm(geoOrigin.lat, geoOrigin.lng, loc.latitude, loc.longitude);
        if (km <= radiusKm) {
          card.distanceKm = roundDistanceKm(km);
          card.area = loc.areaLabel || "";
        }
      }
      pool = pool.filter((card) => Number.isFinite(card.distanceKm));
      // Sorted once so focus-time caregiver lists and slot counts agree on pool order.
      pool.sort((a, b) => a.distanceKm - b.distanceKm);
    }

    const totalCaregivers = pool.length;
    const eligibleIds = new Set(pool.map((c) => c.id));

    const dayBookings = bookingsSnap.docs
      .filter((d) => !excludeBookingId || d.id !== excludeBookingId)
      .map((d) => ({ id: d.id, ...(d.data() || {}) }));

    const computeBusy = (slotStartMs, slotEndPlusCooldownMs) => {
      const busy = new Set();
      let unassignedOverlapping = 0;
      for (const data of dayBookings) {
        const status = String(data.status || "").toLowerCase();
        if (status === "cancelled" || status === "caregiver_noshow" || status === "expired") {
          continue;
        }
        const bStartTs = data.startTime;
        const bEndTs = data.endTime;
        if (!bStartTs || !bEndTs) continue;
        const bStart = bStartTs.toDate ? bStartTs.toDate().getTime() : Number(bStartTs);
        const bEnd = bEndTs.toDate ? bEndTs.toDate().getTime() : Number(bEndTs);
        if (!Number.isFinite(bStart) || !Number.isFinite(bEnd)) continue;

        const bEffectiveEnd = bEnd + SLOT_COOLDOWN_MS;
        if (slotStartMs < bEffectiveEnd && slotEndPlusCooldownMs > bStart) {
          const caregiverId = String(data.servicePersonnelId || data.caregiverId || "");
          if (caregiverId && eligibleIds.has(caregiverId)) {
            busy.add(caregiverId);
          } else if (!caregiverId) {
            unassignedOverlapping += 1;
          }
        }
      }
      return { busy, unassignedOverlapping };
    };

    const outOfRange = geoOrigin != null && totalCaregivers === 0;

    const slots = visibleSlots.map((timeStr) => {
      const [h, m] = timeStr.split(":").map((v) => parseInt(v, 10));
      const slotStartMs = windowStart + (h * 60 + m) * 60 * 1000;
      const slotEndPlusCooldownMs = slotStartMs + durationMs + SLOT_COOLDOWN_MS;

      if (outOfRange) {
        // Nobody pinned within radius for this date - short-circuit so the
        // client can show "no caregivers in your area" instead of a full
        // high-demand picker.
        return {
          time: timeStr,
          status: "out_of_range",
          availableCount: 0,
          totalCaregivers: 0,
        };
      }

      const { busy, unassignedOverlapping } = computeBusy(slotStartMs, slotEndPlusCooldownMs);
      const available = Math.max(0, Math.min(totalCaregivers - busy.size - unassignedOverlapping, totalCaregivers));

      return {
        time: timeStr,
        status: available > 0 ? "available" : "highDemand",
        availableCount: available,
        totalCaregivers,
      };
    });

    let caregivers = null;
    if (hasFocusTime) {
      const [fh, fm] = focusTimeRaw.split(":").map((v) => parseInt(v, 10));
      const focusStartMs = windowStart + (fh * 60 + fm) * 60 * 1000;
      const focusEndCooldownMs = focusStartMs + durationMs + SLOT_COOLDOWN_MS;
      const { busy } = computeBusy(focusStartMs, focusEndCooldownMs);
      caregivers = pool.filter((c) => !busy.has(c.id));
    }

    return {
      success: true,
      slots,
      caregivers,
      radiusKm,
      inRadiusCount: geoOrigin != null ? totalCaregivers : null,
      cityWideCount: geoOrigin != null ? totalCaregiversAllZones : null,
      outOfRange,
    };
  }
);

// Care-recipient contact details for an ASSIGNED caregiver. Replaces the old
// rules-level blanket grant that let every caregiver read every users/{uid}
// document: access is now scoped to a specific booking they deliver.
exports.getCareRecipientContact = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Login required");
    }

    const bookingId = request.data?.bookingId;
    if (!bookingId || typeof bookingId !== "string") {
      throw new HttpsError("invalid-argument", "bookingId required");
    }

    const db = getDb();
    const bookingSnap = await db.collection("bookings").doc(bookingId).get();
    if (!bookingSnap.exists) {
      throw new HttpsError("not-found", "Booking not found");
    }
    const booking = bookingSnap.data() || {};

    const uid = request.auth.uid;
    const isAssigned =
      booking.servicePersonnelId === uid || booking.caregiverId === uid;
    if (!isAssigned && !(await hasStrictAdminSession(request))) {
      throw new HttpsError(
        "permission-denied",
        "Only the assigned caregiver can view customer contact details"
      );
    }

    const userSnap = await db.collection("users").doc(booking.userId).get();
    if (!userSnap.exists) {
      throw new HttpsError("not-found", "Customer profile not found");
    }
    const user = userSnap.data() || {};

    return {
      success: true,
      contact: {
        // Fall back to the number/name entered at booking time so the caregiver
        // always has a way to call, even if the account profile is incomplete.
        name: String(user.name || user.full_name || "").trim() ? user.name || user.full_name : booking.full_name ?? null,
        phone: String(user.phone || "").trim() ? user.phone : booking.phone ?? null,
        email: String(user.email || "").trim() ? user.email : booking.email ?? null,
        profileImage: user.profileImage ?? null,
        emergencyContacts: Array.isArray(user.emergencyContacts)
          ? user.emergencyContacts
          : [],
      },
    };
  }
);

exports.updateBookingProgress = onCall(
  {
    enforceAppCheck: true,
    cors: true,
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Login required");
    }

    const bookingId = request.data?.bookingId;
    const action = String(request.data?.action || "").trim();
    if (!bookingId || typeof bookingId !== "string" || !action) {
      throw new HttpsError("invalid-argument", "bookingId and action required");
    }

    const transitions = {
      start: { from: ["confirmed", "upcoming"], to: "in_progress" },
      request_completion: { from: ["in_progress"], to: "completion_requested" },
    };

    const transition = transitions[action];
    if (!transition) {
      throw new HttpsError("invalid-argument", "Invalid action");
    }

    const db = getDb();
    const bookingRef = db.collection("bookings").doc(bookingId);
    const bookingSnap = await bookingRef.get();
    if (!bookingSnap.exists) {
      throw new HttpsError("not-found", "Booking not found");
    }

    const booking = bookingSnap.data() || {};
    if (booking.servicePersonnelId !== request.auth.uid) {
      throw new HttpsError("permission-denied", "Only assigned caregiver can update progress");
    }
    if (!transition.from.includes(booking.status)) {
      throw new HttpsError("failed-precondition", `Booking must be ${transition.from.join(" or ")}`);
    }

    const patch = {
      status: transition.to,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    if (action === "start") {
      patch.serviceStartedAt = admin.firestore.FieldValue.serverTimestamp();
    }

    await bookingRef.update(patch);

    if (booking.userId) {
      await sendPushNotification(
        booking.userId,
        action === "start" ? "Service Started" : "Service Completion Requested",
        action === "start"
          ? "Your caregiver marked the session as started."
          : "Your caregiver requested service completion verification.",
        action === "start" ? "service_started" : "completion_requested",
        bookingId
      );
    }

    return { success: true, status: transition.to };
  }
);

exports.reportCaregiverNoShow = onCall(
  {
    enforceAppCheck: true,
    cors: true,
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Login required");
    }

    const bookingId = request.data?.bookingId;
    if (!bookingId || typeof bookingId !== "string") {
      throw new HttpsError("invalid-argument", "bookingId required");
    }

    const db = getDb();
    const bookingRef = db.collection("bookings").doc(bookingId);
    const bookingSnap = await bookingRef.get();
    if (!bookingSnap.exists) {
      throw new HttpsError("not-found", "Booking not found");
    }

    const booking = bookingSnap.data() || {};
    if (booking.userId !== request.auth.uid) {
      throw new HttpsError("permission-denied", "Only booking owner can report no-show");
    }

    if (booking.status !== "confirmed" && booking.status !== "upcoming") {
      throw new HttpsError("failed-precondition", "Booking must be confirmed");
    }

    const dateTs = booking.date;
    const bookingDate = dateTs?.toDate ? dateTs.toDate() : null;
    if (!bookingDate) {
      throw new HttpsError("failed-precondition", "Booking date missing");
    }

    const graceEnd = new Date(bookingDate.getTime() + (25 * 60 * 1000));
    if (new Date() < graceEnd) {
      throw new HttpsError("failed-precondition", "Please wait 25 minutes from booking start time");
    }

    await bookingRef.update({
      status: "caregiver_noshow",
      cancelledBy: "system_noshow",
      paymentStatus: booking.paymentStatus === "paid" ? "refund_pending" : booking.paymentStatus,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      noShowReportedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    await logSystemIssue({
      category: "caregiver_noshow",
      severity: "critical",
      referenceId: bookingId,
      referenceDisplayId: booking.displayId || null,
      referenceType: "booking",
      title: "Caregiver No-Show Reported by Customer",
      description: "Customer reported caregiver did not arrive. 100% refund initiated.",
      metadata: {
        caregiverId: booking.servicePersonnelId || booking.caregiverId,
        caregiverName: booking.servicePersonnelName || null,
        bookingDate: booking.date,
        bookingTime: booking.time,
      },
      reportedBy: request.auth.uid,
    });

    await sendPushNotification(
      booking.userId,
      "No-show Reported",
      "Your booking has been marked as caregiver no-show.",
      "noshow_reported",
      bookingId
    );

    return { success: true };
  }
);

exports.changeCaregiver = onCall(
  {
    enforceAppCheck: true,
    cors: true,
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Login required");
    }

    const bookingId = request.data?.bookingId;
    const newCaregiverId = request.data?.newCaregiverId;
    const reason = String(request.data?.reason || "").trim();

    if (!bookingId || typeof bookingId !== "string" || !newCaregiverId || typeof newCaregiverId !== "string") {
      throw new HttpsError("invalid-argument", "bookingId and newCaregiverId required");
    }

    const db = getDb();
    const bookingRef = db.collection("bookings").doc(bookingId);
    const newCaregiverRef = db.collection("users").doc(newCaregiverId);

    const [bookingSnap, newCgSnap, newPersonnelSnap] = await Promise.all([
      bookingRef.get(),
      newCaregiverRef.get(),
      db.collection("servicePersonnel").doc(newCaregiverId).get(),
    ]);
    if (!bookingSnap.exists) {
      throw new HttpsError("not-found", "Booking not found");
    }
    if (!newCgSnap.exists || newCgSnap.data()?.role !== "caregiver") {
      throw new HttpsError("not-found", "New caregiver not found");
    }

    const booking = bookingSnap.data() || {};
    if (booking.userId !== request.auth.uid) {
      throw new HttpsError("permission-denied", "Only booking owner can change caregiver");
    }
    if (booking.status !== "confirmed" && booking.status !== "upcoming") {
      throw new HttpsError("failed-precondition", "Booking must be confirmed");
    }

    const bookingDate = booking.date?.toDate ? booking.date.toDate() : null;
    if (!bookingDate) {
      throw new HttpsError("failed-precondition", "Booking date missing");
    }
    const hoursUntil = (bookingDate.getTime() - Date.now()) / (1000 * 60 * 60);
    if (hoursUntil < 6) {
      throw new HttpsError("failed-precondition", "Cannot change caregiver less than 6 hours before booking");
    }

    if (booking.servicePersonnelId === newCaregiverId) {
      throw new HttpsError("failed-precondition", "New caregiver is same as current caregiver");
    }

    if (Number(booking.caregiverChangeCount || 0) >= 1) {
      throw new HttpsError("failed-precondition", "Only one caregiver change is allowed");
    }

    // The replacement caregiver must be fully bookable for this date: vetted,
    // active/available, profile-complete, not on a day off, and never a
    // scheduled-deletion account. Previously this path checked only the role,
    // so any caregiver email could receive a booking here.
    const bookingDateStr = `${bookingDate.getUTCFullYear()}-${String(bookingDate.getUTCMonth() + 1).padStart(2, "0")}-${String(bookingDate.getUTCDate()).padStart(2, "0")}`;
    const nowIstForChange = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
    const todayIstForChange = `${nowIstForChange.getUTCFullYear()}-${String(nowIstForChange.getUTCMonth() + 1).padStart(2, "0")}-${String(nowIstForChange.getUTCDate()).padStart(2, "0")}`;
    if (
      isPendingDeletion(newPersonnel) ||
      !isAdminApproved(newPersonnel, newCg) ||
      !isEligibleCaregiverDoc(newPersonnel, newCg, bookingDateStr, bookingDate.getUTCDay(), todayIstForChange)
    ) {
      throw new HttpsError("failed-precondition", "New caregiver is not available for this booking");
    }

    const oldCaregiverId = booking.servicePersonnelId || null;
    const newCg = newCgSnap.data() || {};
    const newPersonnel = newPersonnelSnap.data() || {};
    const caregiverName = String(newPersonnel.name || newCg.name || "").trim();

    await bookingRef.update({
      servicePersonnelId: newCaregiverId,
      caregiverId: newCaregiverId,
      servicePersonnelName: caregiverName,
      caregiverName: caregiverName,
      previousCaregiverId: oldCaregiverId,
      caregiverChangeCount: admin.firestore.FieldValue.increment(1),
      caregiverChangeReason: reason || null,
      caregiverChangedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    if (reason) {
      await logSystemIssue({
        category: "caregiver_changed",
        severity: "medium",
        referenceId: bookingId,
        referenceDisplayId: booking.displayId || null,
        referenceType: "booking",
        title: "Caregiver Changed by Customer",
        description: `Customer changed caregiver. Reason: ${reason}`,
        metadata: {
          oldCaregiverId,
          newCaregiverId,
          caregiverName,
          reason,
        },
        reportedBy: request.auth.uid,
      });
    }

    const notifications = [
      sendPushNotification(
        booking.userId,
        "Caregiver Updated",
        "Your booking caregiver has been changed successfully.",
        "caregiver_changed",
        bookingId
      ),
      sendPushNotification(
        newCaregiverId,
        "New Booking Assigned",
        "A booking has been assigned to you.",
        "booking_assigned",
        bookingId
      ),
    ];

    if (oldCaregiverId) {
      notifications.push(
        sendPushNotification(
          oldCaregiverId,
          "Booking Reassigned",
          "One of your bookings has been reassigned.",
          "booking_reassigned",
          bookingId
        )
      );
    }

    await Promise.all(notifications);

    return { success: true };
  }
);

exports.reportCustomerIssue = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Login required");
    }
    const data = request.data || {};
    const referenceId = String(data.referenceId || "").trim();
    const referenceType = String(data.referenceType || "booking").trim().toLowerCase();
    const category = String(data.category || "customer_report").trim().toLowerCase();
    const title = String(data.title || "").trim();
    const description = String(data.description || "").trim();

    if (!referenceId || !title || !description) {
      throw new HttpsError("invalid-argument", "referenceId, title, and description are required");
    }

    const db = getDb();
    let referenceDisplayId = null;
    if (referenceType === "booking") {
      const bSnap = await db.collection("bookings").doc(referenceId).get();
      if (bSnap.exists) {
        const bData = bSnap.data() || {};
        if (bData.userId !== request.auth.uid && bData.familyId !== request.auth.uid) {
          throw new HttpsError("permission-denied", "You can only report issues on your own bookings");
        }
        referenceDisplayId = bData.displayId || null;
      }
    }

    const issueId = await logSystemIssue({
      category,
      severity: "medium",
      referenceId,
      referenceDisplayId,
      referenceType,
      title,
      description,
      metadata: {
        reportedByEmail: request.auth.token.email || null,
        source: "customer_app",
      },
      reportedBy: request.auth.uid,
    });

    return {
      success: true,
      issueId,
    };
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// getMyIssues — the reporter's side of the issues system.
//
// Rules deny direct client reads of `issues` (they carry internal routing
// metadata like severity and assignedTo), so reporters track their own
// reports through this callable. Returns a strictly redacted projection:
// the reporter's own words + lifecycle status. resolutionNotes are included
// only for terminal states, since that's the admin's answer TO the reporter.
// Never exposed: severity, assignedTo, internal metadata, other users' issues.
// ─────────────────────────────────────────────────────────────────────────────
exports.getMyIssues = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Login required");
    }

    const db = getDb();
    const snap = await db
      .collection("issues")
      .where("reportedBy", "==", request.auth.uid)
      .orderBy("createdAt", "desc")
      .limit(50)
      .get();

    const issues = snap.docs.map((doc) => {
      const d = doc.data() || {};
      const status = String(d.status || "open");
      const terminal = status === "resolved" || status === "dismissed";
      const notes = String(d.resolutionNotes || "").trim();
      return {
        id: doc.id,
        displayId: String(d.displayId || ""),
        category: String(d.category || "other"),
        title: String(d.title || "").slice(0, 200),
        description: String(d.description || "").slice(0, 2000),
        status,
        referenceType: String(d.referenceType || ""),
        referenceId: d.referenceId ? String(d.referenceId) : null,
        referenceDisplayId: d.referenceDisplayId ? String(d.referenceDisplayId) : null,
        createdAt: d.createdAt && d.createdAt.toDate ? d.createdAt.toDate().toISOString() : null,
        updatedAt: d.updatedAt && d.updatedAt.toDate ? d.updatedAt.toDate().toISOString() : null,
        resolvedAt: d.resolvedAt && d.resolvedAt.toDate ? d.resolvedAt.toDate().toISOString() : null,
        // The admin's reply-to-reporter - only meaningful once triaged.
        resolutionNotes: terminal && notes ? notes.slice(0, 1000) : null,
      };
    });

    return { success: true, issues };
  }
);

/**
 * rescheduleBooking
 * 
 * Implements the free rescheduling feature:
 * 1. Checks user authorization and booking eligibility (must be paid + confirmed/upcoming).
 * 2. Enforces the > 3h notice window before current scheduled time.
 * 3. Enforces the 3-reschedule limit per booking.
 * 4. Runs a Firestore transaction to atomically:
 *    - Re-verify booking status & prevent concurrent cancel/reschedule races.
 *    - Verify target caregiver is available and has no overlapping booking (with 30-min cooldown).
 *    - Update date, time, startTime, endTime, caregiver, and audit metadata.
 * 5. Dispatches push notifications to customer and affected caregivers.
 */
exports.rescheduleBooking = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Authentication required.");
    }

    const { bookingId, newDate, newTime, newCaregiverId } = request.data || {};
    if (
      !bookingId ||
      typeof bookingId !== "string" ||
      !newDate ||
      typeof newDate !== "string" ||
      !newTime ||
      typeof newTime !== "string" ||
      !newCaregiverId ||
      typeof newCaregiverId !== "string"
    ) {
      throw new HttpsError(
        "invalid-argument",
        "bookingId, newDate (YYYY-MM-DD), newTime (HH:mm), and newCaregiverId are required."
      );
    }

    const trimmedDate = newDate.trim();
    const trimmedTime = newTime.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmedDate)) {
      throw new HttpsError("invalid-argument", "newDate must be in YYYY-MM-DD format.");
    }
    const timeMatch = trimmedTime.match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
    if (!timeMatch) {
      throw new HttpsError("invalid-argument", "newTime must be in HH:mm 24-hour format.");
    }

    const [yearStr, monthStr, dayStr] = trimmedDate.split("-");
    const parsedYear = parseInt(yearStr, 10);
    const parsedMonth = parseInt(monthStr, 10) - 1;
    const parsedDay = parseInt(dayStr, 10);
    const slotHours = parseInt(timeMatch[1], 10);
    const slotMinutes = parseInt(timeMatch[2], 10);

    const newStartTime = new Date(parsedYear, parsedMonth, parsedDay, slotHours, slotMinutes, 0, 0);
    if (Number.isNaN(newStartTime.getTime())) {
      throw new HttpsError("invalid-argument", "Invalid newDate or newTime.");
    }
    if (newStartTime.getTime() <= Date.now()) {
      throw new HttpsError("failed-precondition", "New schedule must be in the future.");
    }

    const db = getDb();
    const bookingRef = db.collection("bookings").doc(bookingId);
    const caregiverUserRef = db.collection("users").doc(newCaregiverId);
    const caregiverPersonnelRef = db.collection("servicePersonnel").doc(newCaregiverId);

    // Initial validation read
    const bookingSnap = await bookingRef.get();
    if (!bookingSnap.exists) {
      throw new HttpsError("not-found", "Booking not found.");
    }

    const booking = bookingSnap.data() || {};
    if (booking.userId !== request.auth.uid) {
      throw new HttpsError("permission-denied", "Booking does not belong to this user.");
    }

    const status = String(booking.status || "").toLowerCase();
    if (status !== "confirmed" && status !== "upcoming") {
      throw new HttpsError(
        "failed-precondition",
        `Booking cannot be rescheduled in its current status (${booking.status}).`
      );
    }

    const paymentStatus = String(booking.paymentStatus || "").toLowerCase();
    if (paymentStatus !== "paid") {
      throw new HttpsError("failed-precondition", "Only paid bookings can be rescheduled.");
    }

    // Notice window check: must be > 3 hours before current scheduled time
    const currentScheduled = getBookingScheduledDate(booking);
    if (!currentScheduled) {
      throw new HttpsError(
        "failed-precondition",
        "Unable to determine current scheduled time for this booking."
      );
    }

    const hoursUntilCurrent = (currentScheduled.getTime() - Date.now()) / (1000 * 60 * 60);
    if (hoursUntilCurrent <= 3) {
      throw new HttpsError(
        "failed-precondition",
        "Bookings can only be rescheduled more than 3 hours before the current scheduled time."
      );
    }

    // Reschedule cap check
    if (Number(booking.rescheduleCount || 0) >= 3) {
      throw new HttpsError(
        "failed-precondition",
        "This booking has reached the maximum limit of 3 reschedules."
      );
    }

    // Duration calculation
    const durationParts = String(booking.duration || "1 hours").split(" ");
    const durationHours = parseInt(durationParts[0], 10) || 1;
    const newEndTime = new Date(newStartTime.getTime() + durationHours * 60 * 60 * 1000);

    const startOfDay = new Date(parsedYear, parsedMonth, parsedDay, 0, 0, 0, 0);
    const endOfDay = new Date(parsedYear, parsedMonth, parsedDay + 1, 0, 0, 0, 0);

    const hours12 = slotHours === 0 ? 12 : slotHours > 12 ? slotHours - 12 : slotHours;
    const ampm = slotHours >= 12 ? "PM" : "AM";
    const formattedDisplayTime = `${String(hours12).padStart(2, "0")}:${String(slotMinutes).padStart(2, "0")} ${ampm}`;

    let oldCaregiverId = null;
    let caregiverChanged = false;
    let assignedCaregiverName = "Caregiver";

    await db.runTransaction(async (t) => {
      const [tBookingSnap, tCgUserSnap, tCgPersonnelSnap] = await Promise.all([
        t.get(bookingRef),
        t.get(caregiverUserRef),
        t.get(caregiverPersonnelRef),
      ]);

      if (!tBookingSnap.exists) {
        throw new HttpsError("not-found", "Booking not found.");
      }

      const tBooking = tBookingSnap.data() || {};
      if (tBooking.userId !== request.auth.uid) {
        throw new HttpsError("permission-denied", "Booking does not belong to this user.");
      }

      const tStatus = String(tBooking.status || "").toLowerCase();
      if (tStatus !== "confirmed" && tStatus !== "upcoming") {
        throw new HttpsError(
          "failed-precondition",
          "Booking cannot be rescheduled in its current status."
        );
      }

      if (String(tBooking.paymentStatus || "").toLowerCase() !== "paid") {
        throw new HttpsError("failed-precondition", "Only paid bookings can be rescheduled.");
      }

      if (Number(tBooking.rescheduleCount || 0) >= 3) {
        throw new HttpsError(
          "failed-precondition",
          "This booking has reached the maximum limit of 3 reschedules."
        );
      }

      if (!tCgUserSnap.exists && !tCgPersonnelSnap.exists) {
        throw new HttpsError("not-found", "Selected caregiver not found.");
      }

      const cgPersonnel = tCgPersonnelSnap.exists ? tCgPersonnelSnap.data() || {} : {};
      const cgUser = tCgUserSnap.exists ? tCgUserSnap.data() || {} : {};
      assignedCaregiverName = String(cgPersonnel.name || cgUser.name || "").trim() || "Caregiver";

      // Verify caregiver overlap on target day
      const cgBookingsSnap = await db
        .collection("bookings")
        .where("servicePersonnelId", "==", newCaregiverId)
        .where("date", ">=", admin.firestore.Timestamp.fromDate(startOfDay))
        .where("date", "<", admin.firestore.Timestamp.fromDate(endOfDay))
        .get();

      const cooldownMs = 30 * 60 * 1000;
      const effectiveNewEnd = new Date(newEndTime.getTime() + cooldownMs);

      for (const doc of cgBookingsSnap.docs) {
        if (doc.id === bookingId) continue;
        const bData = doc.data() || {};
        const bStatus = String(bData.status || "").toLowerCase();
        if (bStatus === "cancelled" || bStatus === "caregiver_noshow" || bStatus === "expired") {
          continue;
        }

        const rawStart = bData.startTime;
        const rawEnd = bData.endTime;
        if (!rawStart || !rawEnd) continue;

        const existingStart = rawStart.toDate ? rawStart.toDate() : new Date(rawStart);
        const existingEnd = rawEnd.toDate ? rawEnd.toDate() : new Date(rawEnd);
        const existingEffectiveEnd = new Date(existingEnd.getTime() + cooldownMs);

        if (newStartTime < existingEffectiveEnd && effectiveNewEnd > existingStart) {
          throw new HttpsError(
            "failed-precondition",
            "Selected caregiver is no longer available at this time. Please pick another slot or caregiver."
          );
        }
      }

      oldCaregiverId = tBooking.servicePersonnelId || tBooking.caregiverId || null;
      caregiverChanged = oldCaregiverId !== newCaregiverId;

      t.update(bookingRef, {
        date: admin.firestore.Timestamp.fromDate(startOfDay),
        time: formattedDisplayTime,
        startTime: admin.firestore.Timestamp.fromDate(newStartTime),
        endTime: admin.firestore.Timestamp.fromDate(newEndTime),
        servicePersonnelId: newCaregiverId,
        caregiverId: newCaregiverId,
        servicePersonnelName: assignedCaregiverName,
        caregiverName: assignedCaregiverName,
        ...(caregiverChanged && oldCaregiverId ? { previousCaregiverId: oldCaregiverId } : {}),
        previousDate: tBooking.date || null,
        previousTime: tBooking.time || null,
        rescheduledAt: admin.firestore.FieldValue.serverTimestamp(),
        rescheduleCount: admin.firestore.FieldValue.increment(1),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    });

    const notifications = [
      sendPushNotification(
        request.auth.uid,
        "Booking Rescheduled",
        `Your booking has been rescheduled to ${trimmedDate} at ${formattedDisplayTime}. No cancellation fee was charged.`,
        "booking_rescheduled",
        bookingId
      ),
    ];

    if (newCaregiverId) {
      notifications.push(
        sendPushNotification(
          newCaregiverId,
          caregiverChanged ? "New Booking Assigned" : "Booking Rescheduled",
          `A booking has been rescheduled to ${trimmedDate} at ${formattedDisplayTime}.`,
          "booking_rescheduled",
          bookingId
        )
      );
    }

    if (caregiverChanged && oldCaregiverId) {
      notifications.push(
        sendPushNotification(
          oldCaregiverId,
          "Booking Reassigned",
          "A scheduled booking has been reassigned due to a reschedule.",
          "booking_reassigned",
          bookingId
        )
      );
    }

    await Promise.all(notifications).catch((err) => {
      console.warn(`[rescheduleBooking] Notification dispatch failed:`, err);
    });

    return {
      success: true,
      newDate: trimmedDate,
      newTime: formattedDisplayTime,
      caregiverChanged,
    };
  }
);

