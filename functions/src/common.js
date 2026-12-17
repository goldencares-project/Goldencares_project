const admin = require("firebase-admin");
if (!admin.apps.length) {
  admin.initializeApp();
}

// Region migration (asia-south1/Mumbai consolidation): all Firestore access goes through
// this named database instead of "(default)", which stayed in asia-south2/Delhi because
// Delhi doesn't support Cloud Functions/Scheduler. See REGION_MIGRATION_PLAN.md.
const { getFirestore } = require("firebase-admin/firestore");
const _productionDb = getFirestore(admin.app(), "production-mumbai");
function getDb() {
  return _productionDb;
}

const { onCall, onRequest, HttpsError } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { defineSecret } = require("firebase-functions/params");
const crypto = require("crypto");

const MAPS_PLATFORM_API_KEY = defineSecret("MAPS_PLATFORM_API_KEY");
const MAPS_PLACES_GEOCODE_API_KEY = defineSecret("MAPS_PLACES_GEOCODE_API_KEY");
const MAPS_GEOCODING_SERVER_API_KEY = defineSecret("MAPS_GEOCODING_SERVER_API_KEY");
const RAZORPAY_KEY_ID_LIVE = defineSecret("RAZORPAY_KEY_ID_LIVE");
const RAZORPAY_KEY_SECRET_LIVE = defineSecret("RAZORPAY_KEY_SECRET_LIVE");
const RAZORPAY_KEY_ID_TEST = defineSecret("RAZORPAY_KEY_ID_TEST");
const RAZORPAY_KEY_SECRET_TEST = defineSecret("RAZORPAY_KEY_SECRET_TEST");
const RAZORPAY_WEBHOOK_SECRET = defineSecret("RAZORPAY_WEBHOOK_SECRET");
const RAZORPAYX_KEY_ID = defineSecret("RAZORPAYX_KEY_ID");
const RAZORPAYX_KEY_SECRET = defineSecret("RAZORPAYX_KEY_SECRET");
const RAZORPAYX_ACCOUNT_NUMBER = defineSecret("RAZORPAYX_ACCOUNT_NUMBER");
const RAZORPAYX_WEBHOOK_SECRET = defineSecret("RAZORPAYX_WEBHOOK_SECRET");
const VAPID_KEY = defineSecret("VAPID_KEY");
const RECAPTCHA_SITE_KEY = defineSecret("RECAPTCHA_SITE_KEY");

const {
  DEFAULT_REFUND_POLICY,
  determineCancellationTransition,
} = require("../lib/refund_logic");
const {
  DEFAULT_PAYOUT_CONFIG,
  DEFAULT_TAX_CONFIG,
  DEFAULT_PLATFORM_FEE_PERCENT,
  resolveFeePercent,
  resolveTdsPercent,
  getFinancialYear,
  resolveEffectiveTdsPercent,
  computeBookingSplit,
  resolveAvailableAt,
  selectEarningsForPayout,
} = require("../lib/earnings_logic");
const { withRetry } = require("../lib/retry");

const EARNINGS_SCHEMA_VERSION = 1;

async function getConfiguredPlatformFeePercent(db) {
  try {
    const snap = await db.collection("config").doc("pricing").get();
    if (!snap.exists) {
      console.warn("config/pricing doc missing, using default platform fee percent");
      return DEFAULT_PLATFORM_FEE_PERCENT;
    }
    const data = snap.data() || {};
    return resolveFeePercent(data.platformFeePercent, DEFAULT_PLATFORM_FEE_PERCENT);
  } catch (err) {
    console.warn("Failed to read config/pricing doc, using default platform fee percent:", err);
    return DEFAULT_PLATFORM_FEE_PERCENT;
  }
}

async function getTaxConfig(db) {
  try {
    const snap = await db.collection("config").doc("tax").get();
    if (!snap.exists) {
      console.warn("config/tax doc missing, using default tax config");
      return { ...DEFAULT_TAX_CONFIG };
    }
    const data = snap.data() || {};
    return { ...DEFAULT_TAX_CONFIG, ...data };
  } catch (err) {
    console.warn("Failed to read config/tax doc, using default tax config:", err);
    return { ...DEFAULT_TAX_CONFIG };
  }
}

async function getPayoutConfig(db) {
  try {
    const snap = await db.collection("config").doc("payouts").get();
    if (!snap.exists) {
      console.warn("config/payouts doc missing, using default payout config");
      return { ...DEFAULT_PAYOUT_CONFIG };
    }
    const data = snap.data() || {};
    return { ...DEFAULT_PAYOUT_CONFIG, ...data };
  } catch (err) {
    console.warn("Failed to read config/payouts doc, using default payout config:", err);
    return { ...DEFAULT_PAYOUT_CONFIG };
  }
}

// Radius (km) used to match families with nearby caregivers. Admin-tunable via
// config/matching without a redeploy; clamped so a typo can't disable matching.
const DEFAULT_MATCHING_RADIUS_KM = 5;
const MATCHING_RADIUS_MIN_KM = 1;
const MATCHING_RADIUS_MAX_KM = 50;

async function getMatchingRadiusKm(db) {
  try {
    const snap = await db.collection("config").doc("matching").get();
    if (!snap.exists) {
      return DEFAULT_MATCHING_RADIUS_KM;
    }
    const raw = Number((snap.data() || {}).matchingRadiusKm);
    if (!Number.isFinite(raw)) {
      return DEFAULT_MATCHING_RADIUS_KM;
    }
    return Math.min(MATCHING_RADIUS_MAX_KM, Math.max(MATCHING_RADIUS_MIN_KM, raw));
  } catch (err) {
    console.warn("Failed to read config/matching doc, using default radius:", err);
    return DEFAULT_MATCHING_RADIUS_KM;
  }
}

async function reverseEarningsForBooking(db, bookingId, reason) {
  if (!bookingId) {
    return { reversed: 0, clawback: 0 };
  }

  const snap = await db
    .collection("earnings")
    .where("bookingId", "==", bookingId)
    .get();

  if (snap.empty) {
    return { reversed: 0, clawback: 0 };
  }

  let reversedCount = 0;
  let clawbackCount = 0;

  const results = await Promise.all(
    snap.docs.map(async (doc) => {
      try {
        let isReversed = false;
        let isClawback = false;

        await db.runTransaction(async (transaction) => {
          const eSnap = await transaction.get(doc.ref);
          if (!eSnap.exists) {
            return;
          }

          const earning = eSnap.data() || {};
          if (earning.status === "reversed") {
            return;
          }

          const caregiverId = earning.caregiverId;
          const netPaise = Number(earning.netPaise || 0);
          const grossPaise = Number(earning.grossPaise || 0);
          const currentStatus = earning.status;
          const fy = earning.financialYear || getFinancialYear(new Date());

          let caregiverSnap = null;
          let caregiverRef = null;

          if (caregiverId) {
            caregiverRef = db.collection("servicePersonnel").doc(caregiverId);
            caregiverSnap = await transaction.get(caregiverRef);
          }

          const caregiverData = caregiverSnap && caregiverSnap.exists ? (caregiverSnap.data() || {}) : {};

          const updates = {
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          };

          if (currentStatus === "held") {
            const currentHeld = Number(caregiverData.heldPaise || 0);
            updates.heldPaise = Math.max(0, currentHeld - netPaise);
          } else if (currentStatus === "available") {
            const currentAvailable = Number(caregiverData.availablePaise || 0);
            updates.availablePaise = Math.max(0, currentAvailable - netPaise);
          } else if (currentStatus === "reserved" || currentStatus === "paid") {
            updates.clawbackPaise = admin.firestore.FieldValue.increment(netPaise);
            console.error(
              `[reverseEarningsForBooking] Payout already ${currentStatus} for caregiver ${caregiverId}, booking ${bookingId}, amount ${netPaise} paise. Recording clawback debt.`
            );
            isClawback = true;
          }

          const currentLifetime = Number(caregiverData.lifetimeEarnedPaise || 0);
          updates.lifetimeEarnedPaise = Math.max(0, currentLifetime - netPaise);

          const fyGrossMap = caregiverData.fyGrossPaise || {};
          const currentFyGross = Number(fyGrossMap[fy] || 0);
          updates.fyGrossPaise = {
            ...fyGrossMap,
            [fy]: Math.max(0, currentFyGross - grossPaise),
          };

          if (caregiverRef) {
            transaction.set(caregiverRef, updates, { merge: true });
          }

          transaction.update(doc.ref, {
            status: "reversed",
            reversedAt: admin.firestore.FieldValue.serverTimestamp(),
            reversalReason: reason || "refund",
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });

          isReversed = true;
        });

        if (isReversed) {
          return isClawback ? "clawback" : "reversed";
        }
        return "skipped";
      } catch (err) {
        console.error(
          `[reverseEarningsForBooking] Failed to reverse earning ${doc.id} for booking ${bookingId}:`,
          err
        );
        return "error";
      }
    })
  );

  for (const res of results) {
    if (res === "reversed" || res === "clawback") {
      reversedCount++;
      if (res === "clawback") {
        clawbackCount++;
      }
    }
  }

  return { reversed: reversedCount, clawback: clawbackCount };
}

function clampWords(input, maxWords) {
  const words = String(input || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length <= maxWords) {
    return words.join(" ");
  }
  return words.slice(0, maxWords).join(" ");
}

function requireSecret(secretParam, message) {
  const value = secretParam.value();
  if (!value) {
    throw new HttpsError("failed-precondition", message);
  }
  return value;
}

function getProjectId() {
  try {
    if (process.env.GCLOUD_PROJECT) return process.env.GCLOUD_PROJECT;
    if (process.env.GCP_PROJECT) return process.env.GCP_PROJECT;
    if (process.env.FIREBASE_CONFIG) {
      const cfg = JSON.parse(process.env.FIREBASE_CONFIG || '{}');
      if (cfg && cfg.projectId) return cfg.projectId;
    }
  } catch (e) {
    console.warn('getProjectId: failed to parse environment', e);
  }
  return '';
}

function isProductionProject() {
  const pid = getProjectId().toLowerCase();
  return pid === 'golden-care-d4863' || pid.includes('production') || pid.includes('prod');
}

function detectRuntimeMode(request) {
  const forced = (process.env.RAZORPAY_FORCE_MODE || '').toLowerCase();
  if (forced === 'live' || forced === 'test') return forced;

  try {
    const req = request && request.rawRequest ? request.rawRequest : null;
    const headers = req && req.headers ? req.headers : {};
    const origin = (headers.origin || headers.referer || headers.host || '').toLowerCase();
    if (origin) {
      if (origin.includes('--')) return 'test';
      const testIndicators = ['test', 'testing', 'staging', 'localhost', '.dev'];
      for (const t of testIndicators) {
        if (origin.includes(t)) return 'test';
      }
      return 'live';
    }
  } catch (e) {
    console.warn('detectRuntimeMode: failed to inspect request headers', e);
  }

  return isProductionProject() ? 'live' : 'test';
}

function getRazorpayCredentials(request) {
  const mode = detectRuntimeMode(request);
  if (mode === 'live') {
    const keyId = RAZORPAY_KEY_ID_LIVE.value();
    const keySecret = RAZORPAY_KEY_SECRET_LIVE.value();
    if (!keyId || !keySecret) {
      throw new HttpsError('failed-precondition', 'Razorpay LIVE credentials not configured for production.');
    }
    return { keyId, keySecret, mode: 'live' };
  }

  const keyId = RAZORPAY_KEY_ID_TEST.value();
  const keySecret = RAZORPAY_KEY_SECRET_TEST.value();
  if (!keyId || !keySecret) {
    throw new HttpsError('failed-precondition', 'Razorpay TEST credentials not configured.');
  }
  return { keyId, keySecret, mode: 'test' };
}

function parseAmountToPaise(value) {
  const num = Number(value || 0);
  if (!Number.isFinite(num) || num <= 0) {
    return 0;
  }
  return Math.round(num * 100);
}

function getLiveServiceAmountPaise(serviceData, booking) {
  if (!serviceData || typeof serviceData !== "object") {
    return 0;
  }

  const bookingDuration = String(booking.duration || "").trim().toLowerCase();
  const options = Array.isArray(serviceData.options) ? serviceData.options : [];
  if (bookingDuration && options.length > 0) {
    const matched = options.find((opt) => {
      const duration = String(opt?.duration || "").trim().toLowerCase();
      return duration && duration === bookingDuration;
    });
    if (matched) {
      return parseAmountToPaise(matched.price);
    }
  }

  return parseAmountToPaise(serviceData.price);
}

async function saveNotification(uid, type, title, body, bookingId = null) {
  try {
    const db = getDb();
    const ref = db
      .collection("users")
      .doc(uid)
      .collection("notifications")
      .doc();

    await ref.set({
      id: ref.id,
      type,
      title,
      body,
      bookingId: bookingId || null,
      isRead: false,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      readAt: null,
      expiresAt: null,
    });
  } catch (error) {
    console.error("[saveNotification] Error:", error);
  }
}

async function sendPushNotification(
  uid,
  title,
  body,
  type,
  bookingId = null,
  data = {}
) {
  try {
    const db = getDb();
    const userDoc = await db.collection("users").doc(uid).get();

    const userData = userDoc.exists ? userDoc.data() || {} : {};
    let token = userData.fcmToken;
    let tokenCollection = "users";

    // Caregivers register their device token on servicePersonnel/{uid}
    // (see client NotificationService.updateFCMToken) - without this fallback
    // every caregiver push was silently dropped.
    if (!token || typeof token !== "string" || token.length < 10) {
      const personnelSnap = await db.collection("servicePersonnel").doc(uid).get();
      if (personnelSnap.exists) {
        const personnelToken = personnelSnap.data()?.fcmToken;
        if (personnelToken && typeof personnelToken === "string" && personnelToken.length >= 10) {
          token = personnelToken;
          tokenCollection = "servicePersonnel";
        }
      }
    }

    await saveNotification(uid, type, title, body, bookingId);

    if (!token || typeof token !== "string" || token.length < 10) {
      return;
    }

    const message = {
      token,
      notification: { title, body },
      data: {
        type,
        bookingId: bookingId || "",
        ...Object.fromEntries(
          Object.entries(data).map(([k, v]) => [k, String(v)])
        ),
      },
      webpush: {
        notification: {
          title,
          body,
          icon: "/icons/Icon-192.png",
          badge: "/icons/Icon-192.png",
          requireInteraction: false,
        },
        fcmOptions: {
          link: bookingId ? `/booking-details/${bookingId}` : "/",
        },
      },
      android: {
        notification: {
          channelId: "goldencare_default",
          sound: "default",
        },
      },
    };

    await admin.messaging().send(message);
  } catch (error) {
    const code = error?.code || "";
    if (
      code === "messaging/registration-token-not-registered" ||
      code === "messaging/invalid-registration-token"
    ) {
      // Null the dead token wherever it may live (users and/or
      // servicePersonnel) so stale devices stop being retried.
      for (const collectionName of ["users", "servicePersonnel"]) {
        try {
          await getDb().collection(collectionName).doc(uid).update({ fcmToken: null });
        } catch (_) {
        }
      }
    }
    console.error("[sendPushNotification] Error:", error?.message || error);
  }
}

function extractRefundFailureReason(error) {
  return String(
    error?.error?.description ||
    error?.error?.reason ||
    error?.message ||
    "refund_failed"
  );
}

function isInsufficientRefundBalanceReason(reason) {
  const normalized = String(reason || "").toLowerCase();
  return (
    normalized.includes("enough balance") ||
    normalized.includes("insufficient balance") ||
    normalized.includes("add funds")
  );
}

function buildRefundRetryTimestamp(minutes = 30) {
  return admin.firestore.Timestamp.fromDate(
    new Date(Date.now() + minutes * 60 * 1000)
  );
}

async function processBookingCancellationWithRefund({
  request,
  bookingId,
  actorUid,
  isAdmin = false,
  cancelledBy = "user",
  refundReason = "user_cancellation",
  familyCancellationMessage = "Your booking was cancelled successfully.",
  caregiverCancellationMessage = "A scheduled booking was cancelled by the family.",
}) {
  const db = getDb();
  const fallbackPercent = await getConfiguredPlatformFeePercent(db);
  const bookingRef = db.collection("bookings").doc(bookingId);
  const staging = {
    requiresGatewayRefund: false,
    providerPaymentId: null,
    transactionId: null,
    totalPaidPaise: 0,
    refundAmountPaise: 0,
    cancellationFeePaise: 0,
    platformFeePaise: 0,
    refundPercent: 0,
    isFullRefund: false,
    familyUid: null,
    caregiverUid: null,
    alreadyRefunded: false,
    alreadyCancelled: false,
    transactionMissing: false,
    refundFailed: false,
    refundFailReason: null,
    refundRetryPending: false,
    isDraftHold: false,
  };

  let transitionScenario = null;

  await db.runTransaction(async (t) => {
    const bookingSnap = await t.get(bookingRef);
    if (!bookingSnap.exists) {
      throw new HttpsError("not-found", "Booking not found");
    }

    const booking = bookingSnap.data() || {};
    if (!isAdmin && booking.userId !== actorUid) {
      throw new HttpsError(
        "permission-denied",
        "Booking does not belong to this user"
      );
    }

    staging.familyUid = booking.userId || actorUid;
    staging.caregiverUid = booking.servicePersonnelId || booking.caregiverId || null;
    staging.transactionId = booking.transactionId || null;
    const initialStatus = String(booking.status || "").toLowerCase();
    staging.isDraftHold = initialStatus === "pending_payment" || (!booking.transactionId && !booking.providerPaymentId);

    let txRef = null;
    let txSnap = null;
    let tx = null;
    if (staging.transactionId) {
      txRef = db.collection("transactions").doc(staging.transactionId);
      txSnap = await t.get(txRef);
      if (txSnap.exists) {
        tx = txSnap.data() || {};
      }
    }

    const resolvedPercent = resolveFeePercent(tx?.platformFeePercent, fallbackPercent);
    const transition = determineCancellationTransition({
      booking,
      transaction: tx,
      transactionExists: !!(txSnap && txSnap.exists),
      policy: { ...DEFAULT_REFUND_POLICY, platformFeePercent: resolvedPercent },
    });
    transitionScenario = transition.scenario;

    switch (transition.scenario) {
      case "already_cancelled": {
        staging.alreadyCancelled = true;
        return;
      }
      case "no_transaction": {
        staging.isDraftHold = true;
        t.update(bookingRef, {
          status: "cancelled",
          paymentStatus: "not_charged",
          cancelledAt: admin.firestore.FieldValue.serverTimestamp(),
          cancelledBy,
          refundAmount: 0,
          refundAmountDisplay: 0,
          refundReason,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        return;
      }
      case "transaction_missing": {
        staging.transactionMissing = true;
        staging.refundFailed = true;
        staging.refundFailReason = "transaction_missing";
        if (staging.transactionId) {
          console.log(`[cancelBooking] transaction ${staging.transactionId} missing for booking ${bookingId}`);
        }
        t.update(bookingRef, {
          status: "cancelled",
          paymentStatus: "refund_failed",
          cancelledAt: admin.firestore.FieldValue.serverTimestamp(),
          cancelledBy,
          refundReason,
          refundFailReason: "transaction_missing",
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        return;
      }
      case "already_refunded": {
        staging.alreadyRefunded = true;
        t.update(bookingRef, {
          status: "cancelled",
          paymentStatus: "refunded",
          cancelledAt: admin.firestore.FieldValue.serverTimestamp(),
          cancelledBy,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        return;
      }
      case "provider_payment_id_missing": {
        staging.refundFailed = true;
        staging.refundFailReason = "provider_payment_id_missing";
        if (txRef) {
          t.update(txRef, {
            status: "refund_failed",
            paymentStatus: "refund_failed",
            refundFailReason: "provider_payment_id_missing",
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
        }
        t.update(bookingRef, {
          status: "cancelled",
          paymentStatus: "refund_failed",
          cancelledAt: admin.firestore.FieldValue.serverTimestamp(),
          cancelledBy,
          refundReason,
          refundFailReason: "provider_payment_id_missing",
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        return;
      }
      case "refund_amount_zero":
      case "gateway_refund_required": {
        staging.requiresGatewayRefund = transition.scenario === "gateway_refund_required";
        staging.providerPaymentId = transition.providerPaymentId || null;
        staging.totalPaidPaise = transition.totalPaidPaise || 0;
        staging.refundAmountPaise = transition.refundAmountPaise || 0;
        staging.cancellationFeePaise = transition.cancellationFeePaise || 0;
        staging.platformFeePaise = transition.platformFeePaise || 0;
        staging.refundPercent = transition.refundPercent || 0;
        staging.isFullRefund = !!transition.isFullRefund;
        if (!staging.requiresGatewayRefund) {
          staging.refundFailed = true;
          staging.refundFailReason = "refund_amount_zero";
        }

        if (txRef && tx) {
          console.log(`[cancelBooking] Found transaction ${staging.transactionId} status=${tx.status} paymentStatus=${tx.paymentStatus} providerPaymentId=${tx.providerPaymentId}`);
        }
        console.log(`[cancelBooking] Refund decision: requiresGatewayRefund=${staging.requiresGatewayRefund} providerPaymentId=${staging.providerPaymentId} refundAmountPaise=${staging.refundAmountPaise}`);

        if (txRef) {
          t.update(txRef, {
            status: staging.requiresGatewayRefund ? "refund_processing" : "refund_failed",
            paymentStatus: staging.requiresGatewayRefund ? "refund_processing" : "refund_failed",
            refundReason,
            refundAmount: staging.refundAmountPaise,
            refundAmountDisplay: parseFloat((staging.refundAmountPaise / 100).toFixed(2)),
            cancellationFee: staging.cancellationFeePaise,
            cancellationFeeDisplay: parseFloat((staging.cancellationFeePaise / 100).toFixed(2)),
            platformFee: staging.platformFeePaise,
            platformFeeDisplay: parseFloat((staging.platformFeePaise / 100).toFixed(2)),
            refundPercent: staging.refundPercent,
            refundRetryPending: false,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            ...(staging.requiresGatewayRefund
              ? {}
              : { refundFailReason: "refund_amount_zero" }),
          });
        }

        t.update(bookingRef, {
          status: "cancelled",
          paymentStatus: staging.requiresGatewayRefund ? "refund_initiated" : "refund_failed",
          cancelledAt: admin.firestore.FieldValue.serverTimestamp(),
          cancelledBy,
          refundAmount: staging.refundAmountPaise,
          refundAmountDisplay: parseFloat((staging.refundAmountPaise / 100).toFixed(2)),
          refundReason,
          refundRetryPending: false,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          ...(staging.requiresGatewayRefund
            ? {}
            : { refundFailReason: "refund_amount_zero" }),
        });
        return;
      }
      default:
        throw new HttpsError("internal", "Unknown cancellation transition.");
    }
  });

  let refundId = null;

  if (
    staging.requiresGatewayRefund &&
    staging.providerPaymentId &&
    staging.transactionId
  ) {
    try {
      const Razorpay = require("razorpay");
      const creds = getRazorpayCredentials(request);
      const razorpay = new Razorpay({
        key_id: creds.keyId,
        key_secret: creds.keySecret,
      });

      const refundNotes = {
        reason: refundReason,
        bookingId,
        refundPercent: String(staging.refundPercent),
        fullRefund: String(staging.isFullRefund),
        cancellationFee: String(staging.cancellationFeePaise),
        platformFee: String(staging.platformFeePaise),
        cancelledBy,
      };

      const initiateRefund = async (speed) => {
        const refund = await razorpay.payments.refund(staging.providerPaymentId, {
          amount: staging.refundAmountPaise,
          speed,
          notes: {
            ...refundNotes,
            speed,
          },
        });
        return refund;
      };

      const txRef = db.collection("transactions").doc(staging.transactionId);

      const markRefundInitiated = async (refund, speed) => {
        refundId = refund.id;
        staging.refundFailed = false;
        staging.refundRetryPending = false;
        staging.refundFailReason = null;
        console.log(
          `[cancelBooking] Refund initiated refundId=${refundId} speed=${speed} for payment ${staging.providerPaymentId}`
        );

        await db.runTransaction(async (t) => {
          const bookingSnap = await t.get(bookingRef);
          const txSnap = await t.get(txRef);
          if (!bookingSnap.exists || !txSnap.exists) {
            return;
          }

          t.update(txRef, {
            status: "refund_initiated",
            paymentStatus: "refund_initiated",
            refundId,
            refundGatewayStatus: refund.status || "created",
            refundInitiatedAt: admin.firestore.FieldValue.serverTimestamp(),
            refundRetryPending: false,
            refundFailReason: admin.firestore.FieldValue.delete(),
            refundNextRetryAt: admin.firestore.FieldValue.delete(),
            refundLastAttemptSpeed: speed,
            refundLastAttemptAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });

          t.update(bookingRef, {
            status: "cancelled",
            paymentStatus: "refund_initiated",
            refundId,
            refundInitiatedAt: admin.firestore.FieldValue.serverTimestamp(),
            refundRetryPending: false,
            refundFailReason: admin.firestore.FieldValue.delete(),
            refundNextRetryAt: admin.firestore.FieldValue.delete(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
        });
      };

      const markRefundFailed = async (reason, retryPending) => {
        const retryAt = retryPending ? buildRefundRetryTimestamp(30) : null;
        staging.refundFailed = true;
        staging.refundFailReason = reason;
        staging.refundRetryPending = retryPending;

        await db.runTransaction(async (t) => {
          const bookingSnap = await t.get(bookingRef);
          const txSnap = await t.get(txRef);
          if (!bookingSnap.exists || !txSnap.exists) {
            return;
          }

          t.update(txRef, {
            status: "refund_failed",
            paymentStatus: "refund_failed",
            refundFailReason: reason,
            refundRetryPending: retryPending,
            refundLastAttemptAt: admin.firestore.FieldValue.serverTimestamp(),
            refundRetryCount: admin.firestore.FieldValue.increment(1),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            ...(retryPending
              ? { refundNextRetryAt: retryAt }
              : { refundNextRetryAt: admin.firestore.FieldValue.delete() }),
          });

          t.update(bookingRef, {
            status: "cancelled",
            paymentStatus: "refund_failed",
            refundFailReason: reason,
            refundRetryPending: retryPending,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            ...(retryPending
              ? { refundNextRetryAt: retryAt }
              : { refundNextRetryAt: admin.firestore.FieldValue.delete() }),
          });
        });
      };

      try {
        const refund = await initiateRefund("optimum");
        await markRefundInitiated(refund, "optimum");
      } catch (optimumError) {
        const optimumReason = extractRefundFailureReason(optimumError);
        console.error("[cancelBooking] Razorpay refund failed (optimum):", optimumError);

        if (isInsufficientRefundBalanceReason(optimumReason)) {
          try {
            const fallbackRefund = await initiateRefund("normal");
            await markRefundInitiated(fallbackRefund, "normal");
          } catch (fallbackError) {
            const fallbackReason = extractRefundFailureReason(fallbackError);
            console.error("[cancelBooking] Razorpay refund failed (normal fallback):", fallbackError);
            await markRefundFailed(
              fallbackReason,
              isInsufficientRefundBalanceReason(fallbackReason)
            );
            refundId = "FAILED";
          }
        } else {
          await markRefundFailed(optimumReason, false);
          refundId = "FAILED";
        }
      }
    } catch (razorpayError) {
      const reason = extractRefundFailureReason(razorpayError);
      console.error("[cancelBooking] Razorpay refund failed:", razorpayError);
      staging.refundFailed = true;
      staging.refundFailReason = reason;

      if (staging.transactionId) {
        const txRef = db.collection("transactions").doc(staging.transactionId);
        await db.runTransaction(async (t) => {
          const bookingSnap = await t.get(bookingRef);
          const txSnap = await t.get(txRef);
          if (!bookingSnap.exists || !txSnap.exists) {
            return;
          }

          t.update(txRef, {
            status: "refund_failed",
            paymentStatus: "refund_failed",
            refundFailReason: reason,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });

          t.update(bookingRef, {
            status: "cancelled",
            paymentStatus: "refund_failed",
            refundFailReason: reason,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
        });
      }
      refundId = "FAILED";
    }
  }

  if (!staging.alreadyCancelled && !staging.isDraftHold && transitionScenario !== "no_transaction") {
    if (staging.familyUid) {
      await sendPushNotification(
        staging.familyUid,
        "Booking cancelled",
        familyCancellationMessage,
        "booking_cancelled",
        bookingId
      );
    }
    if (staging.caregiverUid) {
      await sendPushNotification(
        staging.caregiverUid,
        "Booking cancelled",
        caregiverCancellationMessage,
        "booking_cancelled",
        bookingId
      );
    }
  }

  const cancelledBySuffix = cancelledBy === "admin" ? " by admin" : "";
  const defaultMessage = `Booking cancelled${cancelledBySuffix}.`;

  return {
    success: true,
    bookingId,
    refundAmount: parseFloat((staging.refundAmountPaise / 100).toFixed(2)),
    refundPercent: staging.refundPercent,
    refundId,
    alreadyCancelled: staging.alreadyCancelled,
    refundFailed: staging.refundFailed,
    refundFailReason: staging.refundFailReason,
    refundRetryPending: staging.refundRetryPending,
    message: staging.alreadyCancelled
      ? "Booking already cancelled."
      : staging.refundRetryPending
        ? `${defaultMessage} Refund could not be initiated${staging.refundFailReason ? ` (${staging.refundFailReason})` : ""}. It is queued and will be retried automatically once balance is available.`
        : staging.refundFailed
          ? `${defaultMessage} Refund could not be initiated${staging.refundFailReason ? ` (${staging.refundFailReason})` : ""}.`
          : staging.refundAmountPaise > 0
            ? `${defaultMessage} INR ${(staging.refundAmountPaise / 100).toFixed(2)} refund (${staging.refundPercent}%) initiated.`
            : defaultMessage,
  };
}

async function razorpayxFetch(endpoint, options = {}, keyId, keySecret) {
  const authHeader = `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`;
  const headers = {
    "Content-Type": "application/json",
    Authorization: authHeader,
    ...(options.headers || {}),
  };

  const response = await fetch(`https://api.razorpay.com/v1${endpoint}`, {
    ...options,
    headers,
  });

  const contentType = response.headers.get("content-type") || "";
  let data;
  if (contentType.includes("application/json")) {
    data = await response.json();
  } else {
    data = await response.text();
  }

  if (!response.ok) {
    const errorMsg =
      typeof data === "object" && data !== null
        ? data.error?.description || data.error?.reason || JSON.stringify(data)
        : String(data);
    throw new Error(`RazorpayX API error (${response.status}): ${errorMsg}`);
  }

  return data;
}

async function updatePayoutRequestStatus(db, payoutReqRef, targetStatus, failureReason = null, customSettledAt = null) {
  return await db.runTransaction(async (tx) => {
    const snap = await tx.get(payoutReqRef);
    if (!snap.exists) {
      return { updated: false, reason: "not_found" };
    }
    const data = snap.data() || {};
    const currentStatus = data.status;

    if (currentStatus === targetStatus) {
      return { updated: false, reason: "already_processed" };
    }
    if (currentStatus === "paid") {
      return { updated: false, reason: "already_paid" };
    }
    if (
      (currentStatus === "failed" || currentStatus === "reversed") &&
      (targetStatus === "failed" || targetStatus === "reversed")
    ) {
      return { updated: false, reason: "already_failed" };
    }

    const earningIds = Array.isArray(data.earningIds) ? data.earningIds : [];
    const caregiverId = data.caregiverId;
    const amountPaise = Number(data.amountPaise || 0);

    if (targetStatus === "paid") {
      tx.update(payoutReqRef, {
        status: "paid",
        settledAt: customSettledAt || admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      for (const eId of earningIds) {
        tx.update(db.collection("earnings").doc(eId), {
          status: "paid",
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      }
      return { updated: true, status: "paid" };
    } else if (targetStatus === "failed" || targetStatus === "reversed") {
      tx.update(payoutReqRef, {
        status: targetStatus,
        failureReason: failureReason || null,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      for (const eId of earningIds) {
        tx.update(db.collection("earnings").doc(eId), {
          status: "available",
          payoutRequestId: admin.firestore.FieldValue.delete(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      }
      if (caregiverId && amountPaise > 0) {
        const cRef = db.collection("servicePersonnel").doc(caregiverId);
        tx.set(
          cRef,
          {
            availablePaise: admin.firestore.FieldValue.increment(amountPaise),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      }

      logSystemIssue({
        category: "payout_failed",
        severity: "high",
        referenceId: payoutReqRef.id,
        referenceDisplayId: null,
        referenceType: "payout",
        title: "Caregiver Payout Transfer Failed",
        description: `Payout failed: ${failureReason || 'Banking or gateway error'}. Funds reverted to caregiver balance.`,
        metadata: {
          caregiverId,
          amountPaise,
          failureReason,
        },
      }).catch(() => {});

      return { updated: true, status: targetStatus };
    }

    return { updated: false, reason: "unhandled_status" };
  });
}

/**
 * Generates a human-readable display ID (e.g. "GC-482910").
 * Uses a 6-character base-36 suffix from the provided Firestore doc ID for
 * collision-free deterministic assignment, or falls back to a checked-random
 * loop when no doc ID is available.
 *
 * @param {string} prefix - "GC", "TX", or "ISS"
 * @param {string|null} [docId] - Firestore document ID to derive suffix from (preferred)
 */
function generateDisplayId(prefix = "GC", docId = null) {
  if (docId) {
    // Deterministic: last 6 alphanumeric chars of the Firestore UUID, uppercased.
    // Firestore IDs are 20 random base-62 chars — suffix collision is negligible.
    const clean = docId.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
    const suffix = clean.length > 6 ? clean.slice(-6) : clean.padStart(6, "0");
    return `${prefix}-${suffix}`;
  }
  // Fallback: random 6-digit numeric (for callers without a doc ID yet).
  const num = crypto.randomInt(100000, 999999);
  return `${prefix}-${num}`;
}

/**
 * Automatically logs an operational issue / incident to the `issues` collection.
 * Idempotent: Skips duplicate creation if an open/in_review issue already exists for this reference + category.
 */
async function logSystemIssue({
  category,
  severity = "medium",
  referenceId,
  referenceDisplayId = null,
  referenceType = "booking",
  title,
  description = "",
  metadata = {},
  reportedBy = null,
}) {
  const db = getDb();
  if (!referenceId || !category) return null;

  try {
    const existingSnap = await db
      .collection("issues")
      .where("referenceId", "==", String(referenceId).trim())
      .where("category", "==", String(category).trim().toLowerCase())
      .where("status", "in", ["open", "in_review"])
      .limit(1)
      .get();

    if (!existingSnap.empty) {
      console.log(`[logSystemIssue] Active issue already exists for ${referenceId} (${category})`);
      return existingSnap.docs[0].id;
    }

    const issueRef = db.collection("issues").doc();
    const displayId = generateDisplayId("ISS", issueRef.id);
    const now = admin.firestore.FieldValue.serverTimestamp();

    await issueRef.set({
      displayId,
      category: String(category).trim().toLowerCase(),
      severity: String(severity).trim().toLowerCase(),
      status: "open",
      referenceId: String(referenceId).trim(),
      referenceDisplayId: referenceDisplayId || null,
      referenceType: String(referenceType).trim().toLowerCase(),
      title: String(title || "System Incident").trim(),
      description: String(description || "").trim(),
      metadata: metadata || {},
      reportedBy: reportedBy || null,
      assignedTo: null,
      resolutionNotes: null,
      resolvedAt: null,
      resolvedBy: null,
      createdAt: now,
      updatedAt: now,
    });

    // Increment the real-time counter document so the admin sidebar badge
    // updates instantly via its Firestore snapshot listener.
    db.collection("counters").doc("issues").set(
      {
        openCount: admin.firestore.FieldValue.increment(1),
        updatedAt: now,
      },
      { merge: true }
    ).catch((e) => console.warn("[logSystemIssue] Counter increment failed:", e.message));

    console.log(`[logSystemIssue] Created issue ${issueRef.id} (${displayId}) for ${referenceId}`);
    return issueRef.id;
  } catch (err) {
    console.error("[logSystemIssue] Failed to log issue:", err);
    return null;
  }
}

async function isAdminUser(uid) {
  const authUser = await admin.auth().getUser(uid);
  if (authUser.customClaims?.admin === true) {
    return true;
  }

  const email = String(authUser.email || "").trim().toLowerCase();
  if (!email) {
    return false;
  }

  const adminDoc = await getDb().collection("admin_role_users").doc(email).get();
  return adminDoc.exists && adminDoc.data()?.isActive === true;
}

function normalizePhone(value) {
  const digits = String(value || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 12 && digits.startsWith("91")) return `+${digits}`;
  if (digits.length === 13 && digits.startsWith("91")) return `+${digits}`;
  return `+${digits}`;
}

function phonesMatch(left, right) {
  const a = normalizePhone(left).replace(/\D/g, "").slice(-10);
  const b = normalizePhone(right).replace(/\D/g, "").slice(-10);
  return Boolean(a) && a === b;
}

/**
 * Activation is the email + mobile gate applied to every new web account.
 * Legacy accounts have no `activation` map and stay usable; any account that
 * does have the map must have both OTP steps completed before a callable may
 * act on its behalf. This is enforced server-side so a UI bypass cannot work.
 */
async function requireActiveUser(request, options = {}) {
  if (!request.auth?.uid) {
    throw new HttpsError("unauthenticated", "Login required");
  }
  const snap = await getDb().collection("users").doc(request.auth.uid).get();
  const data = snap.exists ? snap.data() : null;
  if (!data) {
    throw new HttpsError("permission-denied", "Account is not registered");
  }
  const activation = data.activation || null;
  if (activation && activation.complete !== true) {
    throw new HttpsError("permission-denied", "ACTIVATION_REQUIRED");
  }
  if (options.role && data.role !== options.role) {
    throw new HttpsError("permission-denied", `This action requires the ${options.role} role`);
  }
  return { uid: request.auth.uid, data, activation };
}

module.exports = {
  admin,
  getDb,
  generateDisplayId,
  logSystemIssue,
  onCall,
  onRequest,
  HttpsError,
  normalizePhone,
  phonesMatch,
  requireActiveUser,
  onSchedule,
  defineSecret,
  crypto,
  MAPS_PLATFORM_API_KEY,
  MAPS_PLACES_GEOCODE_API_KEY,
  MAPS_GEOCODING_SERVER_API_KEY,
  RAZORPAY_KEY_ID_LIVE,
  RAZORPAY_KEY_SECRET_LIVE,
  RAZORPAY_KEY_ID_TEST,
  RAZORPAY_KEY_SECRET_TEST,
  RAZORPAY_WEBHOOK_SECRET,
  RAZORPAYX_KEY_ID,
  RAZORPAYX_KEY_SECRET,
  RAZORPAYX_ACCOUNT_NUMBER,
  RAZORPAYX_WEBHOOK_SECRET,
  VAPID_KEY,
  RECAPTCHA_SITE_KEY,
  DEFAULT_REFUND_POLICY,
  determineCancellationTransition,
  DEFAULT_PAYOUT_CONFIG,
  DEFAULT_TAX_CONFIG,
  DEFAULT_PLATFORM_FEE_PERCENT,
  resolveFeePercent,
  resolveTdsPercent,
  getFinancialYear,
  resolveEffectiveTdsPercent,
  computeBookingSplit,
  resolveAvailableAt,
  selectEarningsForPayout,
  withRetry,
  EARNINGS_SCHEMA_VERSION,
  getConfiguredPlatformFeePercent,
  getTaxConfig,
  getPayoutConfig,
  getMatchingRadiusKm,
  reverseEarningsForBooking,
  clampWords,
  requireSecret,
  getProjectId,
  isProductionProject,
  detectRuntimeMode,
  getRazorpayCredentials,
  parseAmountToPaise,
  getLiveServiceAmountPaise,
  saveNotification,
  sendPushNotification,
  extractRefundFailureReason,
  isInsufficientRefundBalanceReason,
  buildRefundRetryTimestamp,
  processBookingCancellationWithRefund,
  razorpayxFetch,
  updatePayoutRequestStatus,
  isAdminUser,
};
