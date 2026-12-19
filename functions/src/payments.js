const {
  admin,
  getDb,
  onCall,
  onRequest,
  HttpsError,
  crypto,
  RAZORPAY_KEY_ID_LIVE,
  RAZORPAY_KEY_SECRET_LIVE,
  RAZORPAY_KEY_ID_TEST,
  RAZORPAY_KEY_SECRET_TEST,
  RAZORPAY_WEBHOOK_SECRET,
  RAZORPAYX_KEY_ID,
  RAZORPAYX_KEY_SECRET,
  RAZORPAYX_ACCOUNT_NUMBER,
  RAZORPAYX_WEBHOOK_SECRET,
  detectRuntimeMode,
  getRazorpayCredentials,
  getLiveServiceAmountPaise,
  parseAmountToPaise,
  getConfiguredPlatformFeePercent,
  computeBookingSplit,
  sendPushNotification,
  reverseEarningsForBooking,
  razorpayxFetch,
  updatePayoutRequestStatus,
  getPayoutConfig,
  selectEarningsForPayout,
  generateDisplayId,
  requireActiveUser,
  getMatchingRadiusKm,
} = require("./common");
const { getAdminContext } = require("./admin");
const { isValidCoordinatePair } = require("../lib/geo");
const { countFreeCaregiversInRadius } = require("./caregiver_pool");

// Key-mode overrides are an admin-only capability. Verify the active admin
// session rather than trusting a possibly stale custom claim.
async function hasStrictAdminSession(request) {
  try {
    await getAdminContext(request);
    return true;
  } catch {
    return false;
  }
}

function safeCompareHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string") {
    return false;
  }
  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  if (bufA.length !== bufB.length || bufA.length === 0) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function resolveBookingAmountPaise(booking, liveAmountPaise) {
  const raw = Number(booking.price || booking.amount || 0);
  if (!Number.isFinite(raw) || raw <= 0) return 0;

  if (booking.schemaVersion >= 1) {
    return Math.round(raw);
  }

  const asRupeesPaise = Math.round(raw * 100);
  const asPaise = Math.round(raw);

  if (liveAmountPaise && liveAmountPaise > 0) {
    const rupeesDistance = Math.abs(asRupeesPaise - liveAmountPaise);
    const paiseDistance = Math.abs(asPaise - liveAmountPaise);
    return paiseDistance < rupeesDistance ? asPaise : asRupeesPaise;
  }

  return raw > 10000 ? asPaise : asRupeesPaise;
}

// Web checkout creates the Razorpay order and transaction first, but does NOT
// create a booking until Razorpay confirms payment. The draft lives inside the
// private transaction document; only these allowlisted fields are copied into
// bookings/ when the payment is captured.
const WEB_DRAFT_STRING_FIELDS = [
  "service_name",
  "serviceName",
  "duration",
  "city",
  "address",
  "address_label",
  "preferred_date",
  "preferred_time",
  "full_name",
  "phone",
  "email",
  "elderName",
  "elderGender",
  "relationship",
  "bookingMode",
  "relationToRecipient",
  "language_preference",
  "preferred_contact",
  "notes",
];

function normalizeWebBookingDraft(input, uid, bookingId) {
  const raw = input && typeof input === "object" ? input : {};
  if (raw.id && String(raw.id) !== String(bookingId)) {
    throw new HttpsError("invalid-argument", "Booking reference does not match the draft.");
  }
  const draft = { request_type: "visit", userId: uid };
  for (const field of WEB_DRAFT_STRING_FIELDS) {
    if (raw[field] !== undefined && raw[field] !== null) {
      draft[field] = String(raw[field]).trim();
    }
  }
  draft.serviceId = String(raw.serviceId || "").trim();
  draft.duration_hours = Number(raw.duration_hours);
  draft.elderAge = Number(raw.elderAge);
  if (!Number.isFinite(draft.duration_hours) || draft.duration_hours <= 0) {
    throw new HttpsError("invalid-argument", "Choose a valid visit duration.");
  }
  if (!Number.isFinite(draft.elderAge) || draft.elderAge <= 0) {
    throw new HttpsError("invalid-argument", "Enter the care recipient's age.");
  }
  for (const field of [
    "serviceId",
    "duration",
    "preferred_date",
    "preferred_time",
    "address",
    "full_name",
    "phone",
    "elderName",
  ]) {
    if (!draft[field]) {
      throw new HttpsError("invalid-argument", `Missing booking detail: ${field}.`);
    }
  }
  const phoneDigits = String(draft.phone || "").replace(/\D/g, "");
  if (phoneDigits.length < 10 || phoneDigits.length > 15) {
    throw new HttpsError(
      "invalid-argument",
      "Please enter a valid contact phone number so your caregiver can reach you."
    );
  }
  draft.payment_method = "online";
  draft.paymentStatus = "pending_payment";
  draft.paymentId = "";
  draft.transactionId = "";
  draft.status = "new";
  return draft;
}

function buildPaidBookingFromDraft(draft, paymentId, transactionId, amountPaise) {
  const safeDraft = draft && typeof draft === "object" ? draft : {};
  const amount = Number(amountPaise || 0) / 100;
  const now = admin.firestore.FieldValue.serverTimestamp();
  return {
    ...safeDraft,
    status: "confirmed",
    paymentStatus: "paid",
    payment_method: "online",
    paymentId: paymentId || "",
    transactionId: transactionId || "",
    price: amount,
    amount,
    paidAt: now,
    createdAt: now,
    updatedAt: now,
  };
}

exports.createRazorpayOrder = onCall(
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
    await requireActiveUser(request);

    const data = request.data || {};
    const { bookingId } = data;
    let keyMode = String(data.keyMode || "").toLowerCase();
    const detectedMode = detectRuntimeMode(request);
    let isAdmin = false;
    if (request.auth?.token?.admin) {
      isAdmin = await hasStrictAdminSession(request);
    }
    if (keyMode && keyMode !== detectedMode) {
      if (isAdmin) {
        console.warn(`[createRazorpayOrder] Admin requested keyMode='${keyMode}' overriding detected='${detectedMode}'`);
      } else {
        console.warn(`[createRazorpayOrder] Ignoring client keyMode='${keyMode}' and using detected='${detectedMode}'`);
        keyMode = detectedMode;
      }
    }
    if (!keyMode) keyMode = detectedMode;

    if (!bookingId || typeof bookingId !== "string") {
      throw new HttpsError("invalid-argument", "Invalid bookingId.");
    }

    try {
      const db = getDb();
      const bookingRef = db.collection("bookings").doc(bookingId);
      const bookingDoc = await bookingRef.get();
      // Web checkout passes a draft when no booking exists yet. The booking is
      // created only after Razorpay's callback is verified.
      const isWebDraft = !bookingDoc.exists && !!data.booking;

      if (!bookingDoc.exists && !isWebDraft) {
        throw new HttpsError("not-found", "Booking not found.");
      }

      const booking = isWebDraft
        ? normalizeWebBookingDraft(data.booking, request.auth.uid, bookingId)
        : bookingDoc.data() || {};
      if (booking.userId !== request.auth.uid) {
        throw new HttpsError("permission-denied", "This booking is not yours.");
      }

      if (!isWebDraft) {
        let contactDigits = String(booking.phone || "").replace(/\D/g, "");
        if (contactDigits.length < 10 || contactDigits.length > 15) {
          const userSnap = await db.collection("users").doc(request.auth.uid).get();
          const userPhone = userSnap.exists ? userSnap.data()?.phone : "";
          contactDigits = String(userPhone || "").replace(/\D/g, "");
        }
        if (contactDigits.length < 10 || contactDigits.length > 15) {
          throw new HttpsError(
            "failed-precondition",
            "Please add a valid contact phone number before placing your order."
          );
        }
      }

      if (booking.paymentStatus === "paid") {
        throw new HttpsError(
          "failed-precondition",
          "Booking has already been paid for."
        );
      }

      if (!booking.serviceId || typeof booking.serviceId !== "string") {
        throw new HttpsError("failed-precondition", "Booking is missing a valid service reference.");
      }

      const serviceDoc = await db.collection("services").doc(booking.serviceId).get();
      if (!serviceDoc.exists) {
        throw new HttpsError("failed-precondition", "Service no longer exists for this booking.");
      }

      const liveAmountPaise = getLiveServiceAmountPaise(serviceDoc.data() || {}, booking);
      if (liveAmountPaise <= 0) {
        throw new HttpsError("failed-precondition", "Unable to resolve live service pricing.");
      }

      // Draft pricing is always server-resolved; a client-supplied price is
      // ignored so no one can start a checkout at a stale or tampered amount.
      const bookingAmountPaise = isWebDraft
        ? liveAmountPaise
        : resolveBookingAmountPaise(booking, liveAmountPaise);
      if (bookingAmountPaise !== liveAmountPaise) {
        await bookingRef.set(
          {
            price: liveAmountPaise / 100,
            amount: liveAmountPaise / 100,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true }
        );

        throw new HttpsError(
          "failed-precondition",
          "PRICE_CHANGED",
          {
            code: "PRICE_CHANGED",
            latestAmount: liveAmountPaise / 100,
            previousAmount: bookingAmountPaise / 100,
          }
        );
      }

      // ── Fulfillment gate ────────────────────────────────────────────────
      // Never take money for a slot nobody can serve: when the booking pins a
      // service address, require at least one KYC-vetted caregiver within the
      // configured radius who is actually free for this exact window. Legacy
      // bookings without coordinates (old app versions) skip this gate.
      const bookingLat = Number(booking.latitude);
      const bookingLng = Number(booking.longitude);
      if (isValidCoordinatePair(bookingLat, bookingLng)) {
        const dateTs = booking.date;
        const startTs = booking.startTime;
        const endTs = booking.endTime;
        if (!dateTs || !startTs || !endTs) {
          throw new HttpsError(
            "failed-precondition",
            "Booking is missing its schedule; cannot verify caregiver availability."
          );
        }
        const toMs = (v) => (v.toDate ? v.toDate().getTime() : Number(v));
        const radiusKm = await getMatchingRadiusKm(db);
        let availability = { totalInRadius: 0, freeCount: 0 };
        try {
          availability = await countFreeCaregiversInRadius(db, {
            dateMs: toMs(dateTs),
            startMs: toMs(startTs),
            endMs: toMs(endTs),
            latitude: bookingLat,
            longitude: bookingLng,
            radiusKm,
            excludeBookingId: bookingId,
          });
        } catch (gateErr) {
          // Fail open ONLY on infrastructure errors - a payment must not be
          // blocked because Firestore hiccuped. Log loudly for monitoring.
          console.error("[createRazorpayOrder] fulfillment gate read failed:", gateErr);
          if (gateErr instanceof HttpsError) throw gateErr;
        }
        if (availability.freeCount <= 0) {
          console.warn(
            `[createRazorpayOrder] blocked booking ${bookingId}: 0/${availability.totalInRadius} caregivers within ${radiusKm}km`
          );
          throw new HttpsError(
            "failed-precondition",
            "No caregivers are available in your area for the selected slot. Please choose another time or adjust your location.",
            {
              code: "NO_CAREGIVER_IN_RADIUS",
              radiusKm,
              message:
                "No caregivers are available within your area for the selected slot. Please adjust the location or pick another time.",
            }
          );
        }
      }

      const creds = getRazorpayCredentials(request);
      const keyId = creds.keyId;
      const keySecret = creds.keySecret;

      if (keyMode === "live" && keyId.startsWith("rzp_test_")) {
        throw new HttpsError(
          "failed-precondition",
          "Razorpay server is configured in test mode. Please set live payment secrets."
        );
      }

      if (keyMode === "test" && keyId.startsWith("rzp_live_")) {
        throw new HttpsError(
          "failed-precondition",
          "Razorpay server is configured in live mode for a testing build."
        );
      }

      const pendingWindowMs = 15 * 60 * 1000;
      const nowMs = Date.now();
      const reusableQuery = await db
        .collection("transactions")
        .where("bookingId", "==", bookingId)
        .limit(20)
        .get();

      const reusableTx = reusableQuery.docs.find((doc) => {
        const tx = doc.data() || {};
        const status = String(tx.status || "").toLowerCase();
        const paymentStatus = String(tx.paymentStatus || "").toLowerCase();
        const createdAt = tx.createdAt && typeof tx.createdAt.toDate === "function"
          ? tx.createdAt.toDate().getTime()
          : 0;
        const isPending = ["created", "pending", "payment_initiated"].includes(status) ||
          ["pending", "pending_payment", "initiated"].includes(paymentStatus);
        const isFresh = createdAt > 0 && (nowMs - createdAt) <= pendingWindowMs;
        const txAmount = Number(tx.amount || 0);
        const matchesDraft = isWebDraft
          ? tx.referenceType === "booking_draft" && !!tx.draft
          : tx.referenceType !== "booking_draft";
        return matchesDraft && isPending && isFresh && !!tx.providerOrderId && txAmount === liveAmountPaise;
      });

      if (reusableTx) {
        const tx = reusableTx.data() || {};
        if (!isWebDraft) {
          await db.runTransaction(async (t) => {
            const bookingSnap = await t.get(bookingRef);
            if (!bookingSnap.exists) {
              throw new HttpsError("not-found", "Booking not found.");
            }
            t.update(bookingRef, {
              transactionId: reusableTx.id,
              paymentStatus: "pending_payment",
              status: "pending_payment",
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
          });
        }

        return {
          orderId: tx.providerOrderId,
          transactionId: reusableTx.id,
          amount: tx.amount || liveAmountPaise,
          currency: tx.currency || "INR",
          keyId,
          reused: true,
        };
      }

      const Razorpay = require("razorpay");
      const razorpay = new Razorpay({
        key_id: keyId,
        key_secret: keySecret,
      });

      const orderAmount = liveAmountPaise;
      const orderData = await razorpay.orders.create({
        amount: orderAmount,
        currency: "INR",
        receipt: bookingId,
        notes: {
          bookingId,
          userId: request.auth.uid,
        },
      });

      const configuredFeePercent = await getConfiguredPlatformFeePercent(db);
      const split = computeBookingSplit({
        grossPaise: orderAmount,
        feePercent: configuredFeePercent,
      });
      const platformFeeInPaise = split.feePaise;
      const resolvedFeePercent = split.feePercent;
      const transactionRef = db.collection("transactions").doc();
      let returnExisting = null;

      await db.runTransaction(async (t) => {
        let freshBooking = booking;
        if (!isWebDraft) {
          const freshBookingSnap = await t.get(bookingRef);
          if (!freshBookingSnap.exists) {
            throw new HttpsError("not-found", "Booking not found.");
          }
          freshBooking = freshBookingSnap.data() || {};
          if (freshBooking.userId !== request.auth.uid) {
            throw new HttpsError("permission-denied", "This booking is not yours.");
          }
          if (freshBooking.paymentStatus === "paid") {
            throw new HttpsError(
              "failed-precondition",
              "Booking has already been paid for."
            );
          }
        }

        const activeTransactionId = freshBooking.transactionId;
        if (activeTransactionId) {
          const activeRef = db.collection("transactions").doc(activeTransactionId);
          const activeSnap = await t.get(activeRef);
          if (activeSnap.exists) {
            const activeTx = activeSnap.data() || {};
            const activeStatus = String(activeTx.status || "").toLowerCase();
            const activePaymentStatus = String(activeTx.paymentStatus || "").toLowerCase();
            const activeCreatedAt = activeTx.createdAt && typeof activeTx.createdAt.toDate === "function"
              ? activeTx.createdAt.toDate().getTime()
              : 0;
            const isActivePending = ["created", "pending", "payment_initiated"].includes(activeStatus) ||
              ["pending", "pending_payment", "initiated"].includes(activePaymentStatus);
            const isActiveFresh = activeCreatedAt > 0 && (Date.now() - activeCreatedAt) <= pendingWindowMs;
            if (isActivePending && isActiveFresh && activeTx.providerOrderId) {
              returnExisting = {
                orderId: activeTx.providerOrderId,
                transactionId: activeRef.id,
                amount: activeTx.amount || orderAmount,
                currency: activeTx.currency || "INR",
                keyId,
                reused: true,
              };
              if (!isWebDraft) {
                t.update(bookingRef, {
                  paymentStatus: "pending_payment",
                  status: "pending_payment",
                  updatedAt: admin.firestore.FieldValue.serverTimestamp(),
                });
              }
              return;
            }
          }
        }

        t.set(transactionRef, {
          transactionId: transactionRef.id,
          displayId: generateDisplayId("TX", transactionRef.id),
          referenceType: isWebDraft ? "booking_draft" : "booking",
          referenceId: bookingId,
          bookingId,
          userId: request.auth.uid,
          servicePersonnelId: freshBooking.servicePersonnelId || null,
          amount: orderAmount,
          amountDisplay: orderAmount / 100,
          currency: "INR",
          status: "payment_initiated",
          paymentStatus: "pending_payment",
          provider: "razorpay",
          providerOrderId: orderData.id,
          providerPaymentId: null,
          providerSignature: null,
          platformFee: platformFeeInPaise,
          platformFeeDisplay: platformFeeInPaise / 100,
          platformFeePercent: resolvedFeePercent,
          schemaVersion: 1,
          metadata: {
            serviceId: freshBooking.serviceId || "",
            serviceName: freshBooking.serviceName || freshBooking.serviceType || "",
            bookingDate: freshBooking.date || freshBooking.preferred_date || null,
            duration: freshBooking.duration || "",
          },
          ...(isWebDraft ? { draft: freshBooking } : {}),
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });

        if (!isWebDraft) {
          t.update(bookingRef, {
            transactionId: transactionRef.id,
            paymentStatus: "pending_payment",
            status: "pending_payment",
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
        }
      });

      if (returnExisting) {
        return returnExisting;
      }

      return {
        orderId: orderData.id,
        transactionId: transactionRef.id,
        amount: orderAmount,
        currency: "INR",
        keyId,
      };
    } catch (err) {
      if (err instanceof HttpsError) throw err;
      console.error("createRazorpayOrder error:", err);
      throw new HttpsError("internal", "Failed to create order.");
    }
  }
);

exports.verifyRazorpayPayment = onCall(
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

    const { transactionId, orderId, paymentId, signature } = request.data;

    if (!transactionId || !orderId || !paymentId || !signature) {
      throw new HttpsError(
        "invalid-argument",
        "transactionId, orderId, paymentId, and signature are required."
      );
    }

    try {
      const db = getDb();
      const creds = getRazorpayCredentials(request);
      const keySecret = creds.keySecret;

      const transactionRef = db.collection("transactions").doc(transactionId);

      const body = `${orderId}|${paymentId}`;
      const expectedSignature = crypto
        .createHmac("sha256", keySecret)
        .update(body)
        .digest("hex");
      const signatureMatches = safeCompareHex(expectedSignature, signature);

      let paymentMethod = "unknown";
      if (signatureMatches) {
        try {
          const keyId = creds.keyId;
          const Razorpay = require("razorpay");
          const razorpay = new Razorpay({
            key_id: keyId,
            key_secret: keySecret,
          });
          const paymentDetails = await razorpay.payments.fetch(paymentId);
          paymentMethod = paymentDetails.method || "unknown";
        } catch (e) {
          console.log("[verifyPayment] Could not fetch method:", e);
        }
      }

      const result = {
        bookingId: null,
        familyUid: null,
        caregiverUid: null,
        alreadyCaptured: false,
        invalidSignature: false,
      };

      await db.runTransaction(async (t) => {
        const transactionSnap = await t.get(transactionRef);
        if (!transactionSnap.exists) {
          throw new HttpsError("not-found", "Transaction not found.");
        }

        const transaction = transactionSnap.data() || {};
        if (transaction.userId !== request.auth.uid) {
          throw new HttpsError(
            "permission-denied",
            "This transaction is not yours."
          );
        }

        if (transaction.providerOrderId !== orderId) {
          throw new HttpsError(
            "invalid-argument",
            "Order ID does not match the transaction."
          );
        }

        const bookingId = transaction.referenceId || transaction.bookingId;
        if (!bookingId) {
          throw new HttpsError("not-found", "Booking not found.");
        }

        const isDraft = transaction.referenceType === "booking_draft";
        const draft = isDraft ? transaction.draft : null;
        if (isDraft && (!draft || typeof draft !== "object")) {
          throw new HttpsError("not-found", "Payment draft not found.");
        }

        const bookingRef = db.collection("bookings").doc(bookingId);
        const bookingSnap = await t.get(bookingRef);
        if (!isDraft && !bookingSnap.exists) {
          throw new HttpsError("not-found", "Booking not found.");
        }
        const booking = bookingSnap.data() || {};

        result.bookingId = bookingId;
        result.familyUid = (isDraft ? draft.userId : booking.userId) || transaction.userId || null;
        result.caregiverUid = isDraft
          ? transaction.servicePersonnelId || null
          : booking.servicePersonnelId || booking.caregiverId || transaction.servicePersonnelId || null;

        const alreadyPaid =
          transaction.status === "captured" ||
          transaction.paymentStatus === "captured" ||
          booking.paymentStatus === "paid";

        if (alreadyPaid) {
          result.alreadyCaptured = true;
          return;
        }

        if (!signatureMatches) {
          t.update(transactionRef, {
            status: "failed",
            paymentStatus: "failed",
            providerPaymentId: paymentId,
            providerSignature: signature,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
          if (!isDraft) {
            t.update(bookingRef, {
              paymentStatus: "failed",
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
          }
          result.invalidSignature = true;
          return;
        }

        t.update(transactionRef, {
          status: "captured",
          paymentStatus: "captured",
          providerPaymentId: paymentId,
          providerSignature: signature,
          paymentMethod,
          capturedAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });

        if (isDraft) {
          if (bookingSnap.exists) {
            throw new HttpsError("failed-precondition", "This booking already exists.");
          }
          t.set(
            bookingRef,
            buildPaidBookingFromDraft(draft, paymentId, transactionId, transaction.amount)
          );
        } else {
          t.update(bookingRef, {
            paymentId,
            paymentStatus: "paid",
            transactionId,
            status: "confirmed",
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
        }
      });

      if (result.invalidSignature) {
        throw new HttpsError(
          "failed-precondition",
          "Invalid payment signature."
        );
      }

      if (!result.alreadyCaptured) {
        const bookingTitle = "Booking confirmed";
        const bookingBody = "Your Golden Care booking has been confirmed.";

        if (result.familyUid) {
          await sendPushNotification(
            result.familyUid,
            bookingTitle,
            bookingBody,
            "booking_confirmed",
            result.bookingId
          );
        }
        if (result.caregiverUid) {
          await sendPushNotification(
            result.caregiverUid,
            bookingTitle,
            "A booking has been assigned and confirmed.",
            "booking_confirmed",
            result.bookingId
          );
        }
      }

      return {
        success: true,
        bookingId: result.bookingId,
        transactionId,
        alreadyCaptured: result.alreadyCaptured,
        message: result.alreadyCaptured
          ? "Payment already captured."
          : "Payment verified successfully. Booking confirmed.",
      };
    } catch (err) {
      if (err instanceof HttpsError) throw err;
      console.error("verifyRazorpayPayment error:", err);
      throw new HttpsError("internal", "Payment verification failed");
    }
  }
);

exports.razorpayWebhook = onRequest(
  { enforceAppCheck: false, cors: true, secrets: [RAZORPAY_WEBHOOK_SECRET] },
  async (req, res) => {
    try {
      const db = getDb();
      const webhookSecret = RAZORPAY_WEBHOOK_SECRET.value();

      if (!webhookSecret) {
        console.error("Webhook secret not configured");
        return res.status(500).json({ error: "Webhook not configured" });
      }

      if (!req.rawBody || req.rawBody.length === 0) {
        console.warn("Webhook raw body missing");
        return res.status(400).json({ error: "Invalid payload" });
      }

      const shasum = crypto.createHmac("sha256", webhookSecret);
      shasum.update(req.rawBody);
      const digest = shasum.digest("hex");

      const headerSigRaw = req.get("x-razorpay-signature") || req.headers["x-razorpay-signature"];
      const headerSig = Array.isArray(headerSigRaw) ? headerSigRaw.join("") : String(headerSigRaw || "");
      if (!safeCompareHex(digest, headerSig)) {
        console.warn("Invalid webhook signature");
        return res.status(403).json({ error: "Invalid signature" });
      }

      const event = req.body.event;
      const paymentEntity = req.body.payload?.payment?.entity || null;
      const refundEntity = req.body.payload?.refund?.entity || null;
      const payload = paymentEntity || refundEntity || {};

      async function getTransactionByOrderId(providerOrderId) {
        const query = await db
          .collection("transactions")
          .where("providerOrderId", "==", providerOrderId)
          .limit(1)
          .get();

        if (query.empty) {
          return null;
        }

        return query.docs[0];
      }

      async function getTransactionByPaymentId(providerPaymentId) {
        const query = await db
          .collection("transactions")
          .where("providerPaymentId", "==", providerPaymentId)
          .limit(1)
          .get();

        if (query.empty) {
          return null;
        }

        return query.docs[0];
      }

      if (event === "payment.authorized" || event === "payment.captured") {
        const transactionDoc = await getTransactionByOrderId(payload.order_id);
        if (!transactionDoc) {
          console.warn(`No transaction found for order ${payload.order_id}`);
          return res.status(200).json({ status: "ignored" });
        }

        await db.runTransaction(async (t) => {
          const txSnap = await t.get(transactionDoc.ref);
          if (!txSnap.exists) {
            return;
          }

          const transaction = txSnap.data() || {};
          if (
            transaction.status === "captured" ||
            transaction.paymentStatus === "captured"
          ) {
            return;
          }

          const bookingId = transaction.referenceId || transaction.bookingId;
          const isDraft = transaction.referenceType === "booking_draft";
          let bookingRef = null;
          let bookingSnap = null;
          if (bookingId) {
            bookingRef = db.collection("bookings").doc(bookingId);
            bookingSnap = await t.get(bookingRef);
          }

          t.update(transactionDoc.ref, {
            status: "captured",
            paymentStatus: "captured",
            providerPaymentId: payload.id,
            webhookVerifiedAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });

          if (isDraft && bookingRef && !bookingSnap?.exists && transaction.draft) {
            // Web checkout has no booking until payment succeeds. A captured
            // webhook is authoritative, so create it even if the client never
            // returns from Razorpay.
            t.set(
              bookingRef,
              buildPaidBookingFromDraft(
                transaction.draft,
                payload.id,
                transactionDoc.id,
                transaction.amount
              )
            );
          } else if (!isDraft && bookingSnap && bookingSnap.exists) {
            t.update(bookingRef, {
              paymentId: payload.id,
              paymentStatus: "paid",
              status: "confirmed",
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
          }
        });

        console.log(
          `Payment captured: ${payload.id} for order ${payload.order_id}`
        );
      } else if (event === "payment.failed") {
        const transactionDoc = await getTransactionByOrderId(payload.order_id);
        if (!transactionDoc) {
          console.warn(`No transaction found for failed order ${payload.order_id}`);
          return res.status(200).json({ status: "ignored" });
        }

        await db.runTransaction(async (t) => {
          const txSnap = await t.get(transactionDoc.ref);
          if (!txSnap.exists) {
            return;
          }

          const tx = txSnap.data() || {};
          if (tx.status === "captured" || tx.paymentStatus === "captured") {
            return;
          }

          const bookingId = tx.referenceId || tx.bookingId;
          let bookingRef = null;
          let bookingSnap = null;
          if (bookingId) {
            bookingRef = db.collection("bookings").doc(bookingId);
            bookingSnap = await t.get(bookingRef);
          }

          t.update(transactionDoc.ref, {
            status: "failed",
            paymentStatus: "failed",
            failureReason: payload.error_description || payload.reason || "Payment declined",
            webhookVerifiedAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });

          if (bookingSnap && bookingSnap.exists) {
            t.update(bookingRef, {
              paymentStatus: "failed",
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
          }
        });

        console.log(`Payment failed for order ${payload.order_id}`);
      } else if (event === "refund.processed" || event === "refund.speed_changed") {
        const paymentId = refundEntity?.payment_id;
        const refundId = refundEntity?.id;
        const refundAmount = refundEntity?.amount;

        if (paymentId) {
          const txDoc = await getTransactionByPaymentId(paymentId);

          if (txDoc) {
            let bookingId = null;
            await db.runTransaction(async (t) => {
              const txSnap = await t.get(txDoc.ref);
              if (!txSnap.exists) {
                return;
              }

              const tx = txSnap.data() || {};
              bookingId = tx.referenceId || tx.bookingId;
              if (tx.status === "refunded" && tx.paymentStatus === "refunded") {
                return;
              }

              let bookingRef = null;
              let bookingSnap = null;
              if (bookingId) {
                bookingRef = db.collection("bookings").doc(bookingId);
                bookingSnap = await t.get(bookingRef);
              }

              t.update(txDoc.ref, {
                status: "refunded",
                paymentStatus: "refunded",
                refundId,
                refundAmount,
                refundAmountDisplay: parseFloat((Number(refundAmount || 0) / 100).toFixed(2)),
                refundProcessedAt: admin.firestore.FieldValue.serverTimestamp(),
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
              });

              if (bookingSnap && bookingSnap.exists) {
                t.update(bookingRef, {
                  paymentStatus: "refunded",
                  refundProcessedAt: admin.firestore.FieldValue.serverTimestamp(),
                  updatedAt: admin.firestore.FieldValue.serverTimestamp(),
                });
              }
            });

            if (bookingId) {
              try {
                await reverseEarningsForBooking(db, bookingId, "refund_processed");
              } catch (reversalErr) {
                console.error(
                  `[razorpayWebhook] Failed to reverse earnings for booking ${bookingId}:`,
                  reversalErr
                );
              }
            }
          }
        }
      } else if (event === "refund.failed") {
        const paymentId = refundEntity?.payment_id;
        if (paymentId) {
          const txDoc = await getTransactionByPaymentId(paymentId);

          if (txDoc) {
            await db.runTransaction(async (t) => {
              const txSnap = await t.get(txDoc.ref);
              if (!txSnap.exists) {
                return;
              }

              const tx = txSnap.data() || {};
              const bookingId = tx.referenceId || tx.bookingId;
              let bookingRef = null;
              let bookingSnap = null;
              if (bookingId) {
                bookingRef = db.collection("bookings").doc(bookingId);
                bookingSnap = await t.get(bookingRef);
              }

              t.update(txDoc.ref, {
                status: "refund_failed",
                paymentStatus: "refund_failed",
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
              });

              if (bookingSnap && bookingSnap.exists) {
                t.update(bookingRef, {
                  paymentStatus: "refund_failed",
                  updatedAt: admin.firestore.FieldValue.serverTimestamp(),
                });
              }
            });
          }
        }
      }

      res.status(200).json({ status: "ok" });
    } catch (err) {
      console.error("Webhook error:", err);
      res.status(500).json({ error: "Webhook processing failed" });
    }
  }
);

exports.savePayoutDetails = onCall(
  { secrets: [RAZORPAYX_KEY_ID, RAZORPAYX_KEY_SECRET] },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "User must be authenticated");
    }

    const uid = request.auth.uid;
    const { upiId, accountNumber, ifsc, holderName } = request.data || {};

    const hasUpi = typeof upiId === "string" && upiId.trim().length > 0;
    const hasBank =
      (accountNumber !== undefined && accountNumber !== null) ||
      (ifsc !== undefined && ifsc !== null) ||
      (holderName !== undefined && holderName !== null);

    let isUpiMode = false;
    let cleanedUpi = "";
    let cleanedIfsc = "";
    let cleanedAccNum = "";
    let cleanedHolder = "";

    if (hasUpi) {
      cleanedUpi = upiId.trim();
      if (!/^[\w.\-]+@[\w.\-]+$/.test(cleanedUpi)) {
        throw new HttpsError("invalid-argument", "Invalid UPI ID format");
      }
      isUpiMode = true;
    } else if (hasBank) {
      cleanedHolder = typeof holderName === "string" ? holderName.trim() : "";
      if (!cleanedHolder) {
        throw new HttpsError("invalid-argument", "Holder name is required and cannot be empty");
      }

      cleanedIfsc = typeof ifsc === "string" ? ifsc.trim().toUpperCase() : "";
      if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(cleanedIfsc)) {
        throw new HttpsError("invalid-argument", "Invalid IFSC code format");
      }

      cleanedAccNum =
        typeof accountNumber === "string" || typeof accountNumber === "number"
          ? String(accountNumber).trim()
          : "";
      if (!/^\d{9,18}$/.test(cleanedAccNum)) {
        throw new HttpsError("invalid-argument", "Account number must be 9-18 digits");
      }
      isUpiMode = false;
    } else {
      throw new HttpsError(
        "invalid-argument",
        "Must provide either upiId or bank account details (accountNumber, ifsc, holderName)"
      );
    }

    const db = getDb();
    const personnelRef = db.collection("servicePersonnel").doc(uid);
    const personnelSnap = await personnelRef.get();
    const personnelData = personnelSnap.exists ? personnelSnap.data() || {} : {};

    const keyId = RAZORPAYX_KEY_ID.value();
    const keySecret = RAZORPAYX_KEY_SECRET.value();

    let contactId = personnelData.razorpayxContactId;
    if (!contactId) {
      const contactName =
        cleanedHolder ||
        personnelData.name ||
        request.auth.token.name ||
        `Caregiver ${uid}`;
      const contactEmail = personnelData.email || request.auth.token.email || undefined;
      const contactPhone = personnelData.phone || personnelData.contact || undefined;

      const contactPayload = {
        name: contactName,
        type: "employee",
        reference_id: uid,
      };
      if (contactEmail) contactPayload.email = contactEmail;
      if (contactPhone) contactPayload.contact = contactPhone;

      const contactRes = await razorpayxFetch(
        "/contacts",
        { method: "POST", body: JSON.stringify(contactPayload) },
        keyId,
        keySecret
      );
      contactId = contactRes.id;
    }

    let fundPayload;
    if (isUpiMode) {
      fundPayload = {
        contact_id: contactId,
        account_type: "vpa",
        vpa: {
          address: cleanedUpi,
        },
      };
    } else {
      fundPayload = {
        contact_id: contactId,
        account_type: "bank_account",
        bank_account: {
          name: cleanedHolder,
          ifsc: cleanedIfsc,
          account_number: cleanedAccNum,
        },
      };
    }

    const fundRes = await razorpayxFetch(
      "/fund_accounts",
      { method: "POST", body: JSON.stringify(fundPayload) },
      keyId,
      keySecret
    );
    const fundAccountId = fundRes.id;

    let payoutDetails;
    if (isUpiMode) {
      const atIndex = cleanedUpi.indexOf("@");
      const localPart = atIndex > 0 ? cleanedUpi.slice(0, atIndex) : cleanedUpi;
      const domainPart = atIndex > 0 ? cleanedUpi.slice(atIndex) : "";
      const maskedLocal =
        localPart.length <= 2
          ? "*".repeat(localPart.length)
          : `${localPart.slice(0, 2)}${"*".repeat(Math.max(3, localPart.length - 2))}`;
      payoutDetails = {
        type: "upi",
        upiMasked: `${maskedLocal}${domainPart}`,
        verified: true,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      };
    } else {
      payoutDetails = {
        type: "bank_account",
        accountLast4: cleanedAccNum.slice(-4),
        ifsc: cleanedIfsc,
        holderName: cleanedHolder,
        verified: true,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      };
    }

    await personnelRef.set(
      {
        payoutDetails,
        razorpayxContactId: contactId,
        razorpayxFundAccountId: fundAccountId,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    return { success: true, fundAccountId };
  }
);

// Shared payout engine: selects all available earnings, reserves them in a
// transaction, and fires the RazorpayX payout with an idempotency key (rolling
// back on a definitive failure). Used by the caregiver-initiated callable and
// by the scheduled-deletion executor's final auto-withdrawal, which passes
// bypassMinBalance so a sub-minimum balance can't strand the account forever.
// Throws HttpsError; callers without an HTTP caller context should catch and
// inspect `error.code`.
async function createPayoutRequestCore(db, uid, { bypassMinBalance = false } = {}) {
    const config = await getPayoutConfig(db);
    if (config.payoutsEnabled === false) {
        throw new HttpsError("failed-precondition", "Payouts are temporarily disabled");
    }

    const personnelSnap = await db.collection("servicePersonnel").doc(uid).get();
    const personnelData = personnelSnap.exists ? personnelSnap.data() || {} : {};
    const payoutDetails = personnelData.payoutDetails;
    const razorpayxFundAccountId = personnelData.razorpayxFundAccountId;

    if (!payoutDetails || payoutDetails.verified !== true || !razorpayxFundAccountId) {
        throw new HttpsError("failed-precondition", "Add your payout details first");
    }

    const earningsSnap = await db
        .collection("earnings")
        .where("caregiverId", "==", uid)
        .where("status", "==", "available")
        .get();

    const earnings = earningsSnap.docs.map((doc) => {
        const data = doc.data() || {};
        return {
            id: doc.id,
            ...data,
            availableAt: data.availableAt?.toDate ? data.availableAt.toDate() : data.availableAt,
        };
    });

    // bypassMinBalance drops the effective threshold to 1 paise: any positive
    // balance becomes withdrawable. netPaise > 0 is still enforced inside
    // selectEarningsForPayout, so zero-value rows can't be reserved.
    const { selected, totalPaise, eligible, reason } = selectEarningsForPayout(
        earnings,
        bypassMinBalance ? 1 : config.minRedeemPaise
    );

    if (!eligible) {
        let msg = "Not eligible for payout";
        if (reason === "no_available_earnings") {
            msg = "No available earnings for payout";
        } else if (reason === "below_minimum") {
            const threshold = (Number(config.minRedeemPaise || 0) / 100).toFixed(2);
            msg = `Available earnings are below minimum threshold of ₹${threshold}`;
        }
        throw new HttpsError("failed-precondition", msg);
    }

    const payoutReqRef = db.collection("payoutRequests").doc();
    const payoutRequestId = payoutReqRef.id;

    await db.runTransaction(async (tx) => {
      const caregiverRef = db.collection("servicePersonnel").doc(uid);
      const caregiverTxSnap = await tx.get(caregiverRef);
      const currentAvailablePaise = caregiverTxSnap.exists
        ? Number(caregiverTxSnap.data()?.availablePaise || 0)
        : 0;

      const selectedDocSnaps = [];
      for (const item of selected) {
        const eRef = db.collection("earnings").doc(item.id);
        const eSnap = await tx.get(eRef);
        selectedDocSnaps.push({ id: item.id, ref: eRef, snap: eSnap });
      }

      for (const item of selectedDocSnaps) {
        if (!item.snap.exists || item.snap.data()?.status !== "available") {
          throw new Error("One or more selected earnings are no longer available");
        }
      }

      const newAvailablePaise = Math.max(0, currentAvailablePaise - totalPaise);

      tx.set(payoutReqRef, {
        payoutRequestId,
        caregiverId: uid,
        amountPaise: totalPaise,
        status: "processing",
        earningIds: selected.map((e) => e.id),
        razorpayxPayoutId: null,
        failureReason: null,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        settledAt: null,
      });

      for (const item of selectedDocSnaps) {
        tx.update(item.ref, {
          status: "reserved",
          payoutRequestId,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      }

      tx.set(
        caregiverRef,
        {
          availablePaise: newAvailablePaise,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    });

    const payoutMode = payoutDetails.type === "upi" ? "UPI" : "IMPS";
    const payoutPayload = {
      account_number: RAZORPAYX_ACCOUNT_NUMBER.value(),
      fund_account_id: razorpayxFundAccountId,
      amount: totalPaise,
      currency: "INR",
      mode: payoutMode,
      purpose: "payout",
      queue_if_low_balance: true,
      reference_id: payoutRequestId,
      narration: "Caregiver Payout",
    };

    let payoutRes;
    try {
      payoutRes = await razorpayxFetch(
        "/payouts",
        {
          method: "POST",
          headers: {
            "X-Payout-Idempotency": payoutRequestId,
          },
          body: JSON.stringify(payoutPayload),
        },
        RAZORPAYX_KEY_ID.value(),
        RAZORPAYX_KEY_SECRET.value()
      );
    } catch (err) {
      const errorMsg = err.message || "RazorpayX payout HTTP call failed";
      console.error(`[requestPayout] RazorpayX payout failed for request ${payoutRequestId}:`, err);

      let shouldRollback = false;
      try {
        const checkRes = await razorpayxFetch(
          `/payouts?reference_id=${payoutRequestId}`,
          { method: "GET" },
          RAZORPAYX_KEY_ID.value(),
          RAZORPAYX_KEY_SECRET.value()
        );
        const items = checkRes?.items;
        if (Array.isArray(items) && items.length === 0) {
          shouldRollback = true;
        } else if (Array.isArray(items) && items.length > 0) {
          const fetchedStatus = items[0]?.status;
          if (["rejected", "failed", "reversed"].includes(fetchedStatus)) {
            shouldRollback = true;
          } else if (items[0]?.id) {
            await payoutReqRef.update({
              razorpayxPayoutId: items[0].id,
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            }).catch(() => {});
          }
        }
      } catch (checkErr) {
        console.error(
          `[requestPayout] Could not verify payout status for ${payoutRequestId}:`,
          checkErr
        );
        shouldRollback = false;
      }

      if (shouldRollback) {
        try {
          await db.runTransaction(async (rollbackTx) => {
            const pSnap = await rollbackTx.get(payoutReqRef);
            if (pSnap.exists && pSnap.data()?.status === "processing") {
              rollbackTx.update(payoutReqRef, {
                status: "failed",
                failureReason: errorMsg,
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
              });
              for (const item of selected) {
                const eRef = db.collection("earnings").doc(item.id);
                rollbackTx.update(eRef, {
                  status: "available",
                  payoutRequestId: admin.firestore.FieldValue.delete(),
                  updatedAt: admin.firestore.FieldValue.serverTimestamp(),
                });
              }
              const cRef = db.collection("servicePersonnel").doc(uid);
              rollbackTx.set(
                cRef,
                {
                  availablePaise: admin.firestore.FieldValue.increment(totalPaise),
                  updatedAt: admin.firestore.FieldValue.serverTimestamp(),
                },
                { merge: true }
              );
            }
          });
        } catch (rollbackErr) {
          console.error(
            `[requestPayout] CRITICAL: Failed to rollback reserved earnings for payout ${payoutRequestId}:`,
            rollbackErr
          );
        }
      } else {
        console.error(
          `[requestPayout] CRITICAL: Payout ${payoutRequestId} HTTP call failed but RazorpayX payout may be processing/succeeded or status is ambiguous. Leaving as processing for webhook/reconciliation.`
        );
      }

      throw new HttpsError("internal", `Payout request failed: ${errorMsg}`);
    }

    const razorpayxPayoutId = payoutRes.id;
    await payoutReqRef.update({
      razorpayxPayoutId,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    return {
      payoutRequestId,
      amountPaise: totalPaise,
      status: "processing",
    };
}

exports.requestPayout = onCall(
  { secrets: [RAZORPAYX_KEY_ID, RAZORPAYX_KEY_SECRET, RAZORPAYX_ACCOUNT_NUMBER] },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "User must be authenticated");
    }

    return createPayoutRequestCore(getDb(), request.auth.uid);
  }
);

exports.createPayoutRequestCore = createPayoutRequestCore;

exports.razorpayxPayoutWebhook = onRequest(
  { enforceAppCheck: false, cors: true, secrets: [RAZORPAYX_WEBHOOK_SECRET] },
  async (req, res) => {
    try {
      const webhookSecret = RAZORPAYX_WEBHOOK_SECRET.value();
      if (!webhookSecret) {
        console.error("[razorpayxPayoutWebhook] Webhook secret not configured");
        return res.status(500).json({ error: "Webhook not configured" });
      }

      if (!req.rawBody || req.rawBody.length === 0) {
        console.warn("[razorpayxPayoutWebhook] Webhook raw body missing");
        return res.status(400).json({ error: "Invalid payload" });
      }

      const shasum = crypto.createHmac("sha256", webhookSecret);
      shasum.update(req.rawBody);
      const digest = shasum.digest("hex");

      const headerSigRaw =
        req.get("x-razorpay-signature") || req.headers["x-razorpay-signature"];
      const headerSig = Array.isArray(headerSigRaw)
        ? headerSigRaw.join("")
        : String(headerSigRaw || "");

      if (!safeCompareHex(digest, headerSig)) {
        console.warn("[razorpayxPayoutWebhook] Invalid signature");
        return res.status(403).json({ error: "Invalid signature" });
      }

      const event = req.body?.event;
      const payoutEntity = req.body?.payload?.payout?.entity || null;

      if (!event || !payoutEntity) {
        return res.status(200).json({ status: "ignored" });
      }

      const db = getDb();
      const razorpayxPayoutId = payoutEntity.id;
      const referenceId = payoutEntity.reference_id;

      let payoutReqDoc = null;
      if (razorpayxPayoutId) {
        const querySnap = await db
          .collection("payoutRequests")
          .where("razorpayxPayoutId", "==", razorpayxPayoutId)
          .limit(1)
          .get();
        if (!querySnap.empty) {
          payoutReqDoc = querySnap.docs[0];
        }
      }

      if (!payoutReqDoc && referenceId) {
        const docSnap = await db.collection("payoutRequests").doc(referenceId).get();
        if (docSnap.exists) {
          payoutReqDoc = docSnap;
        }
      }

      if (!payoutReqDoc) {
        console.warn(
          "[razorpayxPayoutWebhook] Payout request not found for entity:",
          razorpayxPayoutId,
          referenceId
        );
        return res.status(200).json({ status: "not_found" });
      }

      let targetStatus = null;
      let failureReason = null;
      let settledAt = null;

      if (event === "payout.processed") {
        targetStatus = "paid";
        settledAt = payoutEntity.processed_at
          ? admin.firestore.Timestamp.fromMillis(payoutEntity.processed_at * 1000)
          : admin.firestore.FieldValue.serverTimestamp();
      } else if (
        event === "payout.failed" ||
        event === "payout.rejected"
      ) {
        targetStatus = "failed";
        failureReason =
          payoutEntity.status_details?.reason ||
          payoutEntity.failure_reason ||
          `RazorpayX payout event: ${event}`;
      } else if (event === "payout.reversed") {
        targetStatus = "reversed";
        failureReason =
          payoutEntity.status_details?.reason ||
          payoutEntity.failure_reason ||
          "RazorpayX payout reversed";
      }

      if (!targetStatus) {
        return res.status(200).json({ status: "ignored" });
      }

      const result = await updatePayoutRequestStatus(
        db,
        payoutReqDoc.ref,
        targetStatus,
        failureReason,
        settledAt
      );

      return res.status(200).json({ status: "ok", ...result });
    } catch (err) {
      console.error("[razorpayxPayoutWebhook] Internal error handling webhook:", err);
      return res.status(500).json({ error: "Internal server error" });
    }
  }
);

// Pure helpers exposed for unit tests; not a callable.
exports.__testing = { normalizeWebBookingDraft, buildPaidBookingFromDraft };
