const {
  admin,
  getDb,
  logSystemIssue,
  onSchedule,
  RAZORPAY_KEY_ID_LIVE,
  RAZORPAY_KEY_SECRET_LIVE,
  RAZORPAY_KEY_ID_TEST,
  RAZORPAY_KEY_SECRET_TEST,
  RAZORPAYX_KEY_ID,
  RAZORPAYX_KEY_SECRET,
  RAZORPAYX_ACCOUNT_NUMBER,
  getRazorpayCredentials,
  extractRefundFailureReason,
  isInsufficientRefundBalanceReason,
  buildRefundRetryTimestamp,
  sendPushNotification,
  razorpayxFetch,
  updatePayoutRequestStatus,
} = require("./common");
const {
  DELETION_BLOCKING_BOOKING_STATUSES,
  evaluateDeletionExecution,
  shouldSendDeletionReminder,
  isDeletionOverdue,
  userAnonymizationPatch,
  personnelAnonymizationPatch,
  normalizeWhitelistEmail,
} = require("../lib/account_deletion");
// For the scheduled-deletion auto-withdrawal. Secrets must also be declared on
// the executor's onSchedule options or RAZORPAYX_*.value() stays empty there.
const { createPayoutRequestCore } = require("./payments");

// Web checkout keeps unpaid drafts inside transactions/{id}.draft; the booking
// is only written after capture. Mark abandoned drafts expired but keep the
// transaction so a late Razorpay webhook can still reconcile a real payment.
async function expireAbandonedWebDrafts(cutoffMs) {
  const snap = await getDb()
    .collection("transactions")
    .where("referenceType", "==", "booking_draft")
    .get();

  let expired = 0;
  for (const doc of snap.docs) {
    const tx = doc.data() || {};
    const status = String(tx.status || "").toLowerCase();
    if (["captured", "paid", "success", "expired", "cancelled", "failed"].includes(status)) continue;
    if (tx.paymentStatus === "captured") continue;
    const created = tx.createdAt;
    const createdMs = created && typeof created.toDate === "function"
      ? created.toDate().getTime()
      : Number(created) || 0;
    if (!createdMs || createdMs >= cutoffMs) continue;
    await doc.ref.update({
      status: "expired",
      paymentStatus: "expired",
      expiryReason: "payment_timeout_15min",
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    expired += 1;
  }
  if (expired) {
    console.log(`[cleanupExpiredPayments] Expired ${expired} abandoned web payment drafts`);
  }
}

async function runCleanupExpiredPayments() {
    const now = admin.firestore.Timestamp.now();
    const cutoff = new admin.firestore.Timestamp(
      now.seconds - (15 * 60),
      now.nanoseconds
    );

    console.log(
      "[cleanupExpiredPayments] Running at:",
      now.toDate().toISOString()
    );
    console.log(
      "[cleanupExpiredPayments] Cutoff:",
      cutoff.toDate().toISOString()
    );

    try {
      const draftCutoffMs = Date.now() - 15 * 60 * 1000;
      await expireAbandonedWebDrafts(draftCutoffMs);

      const [statusSnap, paymentSnap] = await Promise.all([
        getDb()
          .collection("bookings")
          .where("status", "==", "pending_payment")
          .get(),
        getDb()
          .collection("bookings")
          .where("paymentStatus", "==", "pending_payment")
          .get(),
      ]);
      const byId = new Map();
      for (const doc of [...statusSnap.docs, ...paymentSnap.docs]) byId.set(doc.id, doc);
      const snap = { docs: [...byId.values()], empty: byId.size === 0 };

      if (snap.empty) {
        console.log("[cleanupExpiredPayments] No pending_payment bookings found");
        return;
      }

      const cutoffMs = Date.now() - 5 * 60 * 1000;
      const expiredDocs = snap.docs.filter((doc) => {
        const data = doc.data() || {};
        const created = data.createdAt;
        if (!created) return false;
        const createdMs = typeof created.toDate === "function" ? created.toDate().getTime() : (typeof created === 'number' ? created : 0);
        return createdMs > 0 && createdMs < cutoffMs;
      });

      if (expiredDocs.length === 0) {
        console.log("[cleanupExpiredPayments] No expired bookings found after filtering");
        return;
      }

      console.log(`[cleanupExpiredPayments] Found ${expiredDocs.length} expired bookings`);

      const batchSize = 500;
      for (let i = 0; i < expiredDocs.length; i += batchSize) {
        const chunk = expiredDocs.slice(i, i + batchSize);
        for (const bookingDoc of chunk) {
          await getDb().runTransaction(async (t) => {
            const freshBookingSnap = await t.get(bookingDoc.ref);
            if (!freshBookingSnap.exists) return;
            const booking = freshBookingSnap.data() || {};
            if (booking.status !== "pending_payment" && booking.paymentStatus !== "pending_payment") return;

            let txRef = null;
            let txSnap = null;
            if (booking.transactionId) {
              txRef = getDb().collection("transactions").doc(booking.transactionId);
              txSnap = await t.get(txRef);
            }

            t.update(bookingDoc.ref, {
              status: "expired",
              paymentStatus: "expired",
              expiredAt: admin.firestore.FieldValue.serverTimestamp(),
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
              expiryReason: "payment_timeout_5min",
            });

            if (txSnap && txSnap.exists) {
              const tx = txSnap.data() || {};
              if (tx.status !== "captured" && tx.paymentStatus !== "captured") {
                t.update(txRef, {
                  status: "cancelled",
                  paymentStatus: "cancelled",
                  updatedAt: admin.firestore.FieldValue.serverTimestamp(),
                  cancellationReason: "payment_timeout_5min",
                });
              }
            }
          });

          console.log(`[cleanupExpiredPayments] Expiring booking: ${bookingDoc.id}`);
        }

        console.log(`[cleanupExpiredPayments] Batch ${Math.floor(i / batchSize) + 1} committed`);
      }

      console.log(`[cleanupExpiredPayments] Done. Expired ${expiredDocs.length} bookings`);
    } catch (error) {
      console.error("[cleanupExpiredPayments] Error:", error);
      throw error;
    }
}

async function runRetryQueuedRefunds() {
    const db = getDb();
    const now = new Date();
    const nowMs = now.getTime();

    console.log("[retryQueuedRefunds] Running at:", now.toISOString());

    // Note: A composite index on collection 'transactions' (refundRetryPending ASC, refundNextRetryAt ASC) may be required.
    const retrySnap = await db
      .collection("transactions")
      .where("refundRetryPending", "==", true)
      .where("refundNextRetryAt", "<=", admin.firestore.Timestamp.fromDate(now))
      .limit(200)
      .get();

    if (retrySnap.empty) {
      console.log("[retryQueuedRefunds] No queued refunds found");
      return;
    }

    const creds = getRazorpayCredentials();
    const Razorpay = require("razorpay");
    const razorpay = new Razorpay({
      key_id: creds.keyId,
      key_secret: creds.keySecret,
    });

    let retriedSuccess = 0;
    let retriedQueued = 0;
    let retriedFinalFailed = 0;

    const results = await Promise.all(
      retrySnap.docs.map(async (txDoc) => {
        const tx = txDoc.data() || {};
        const paymentStatus = String(tx.paymentStatus || tx.status || "").toLowerCase();
        const retryAt = tx.refundNextRetryAt;
        const retryAtMs =
          retryAt && typeof retryAt.toDate === "function" ? retryAt.toDate().getTime() : 0;

        if (
          paymentStatus === "refunded" ||
          paymentStatus === "refund_initiated" ||
          paymentStatus === "refund_processing"
        ) {
          await txDoc.ref.update({
            refundRetryPending: false,
            refundNextRetryAt: admin.firestore.FieldValue.delete(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
          return "skip";
        }

        if (retryAtMs > 0 && retryAtMs > nowMs) {
          return "skip";
        }

        const paymentId = tx.providerPaymentId || tx.paymentId || null;
        const amountPaise = Number(tx.refundAmount || 0);
        const bookingId = tx.referenceId || tx.bookingId || null;

        if (!paymentId || !Number.isFinite(amountPaise) || amountPaise <= 0) {
          await txDoc.ref.update({
            status: "refund_failed",
            paymentStatus: "refund_failed",
            refundFailReason: "retry_payload_invalid",
            refundRetryPending: false,
            refundNextRetryAt: admin.firestore.FieldValue.delete(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });

          if (bookingId) {
            const bookingRef = db.collection("bookings").doc(bookingId);
            await bookingRef.update({
              paymentStatus: "refund_failed",
              refundFailReason: "retry_payload_invalid",
              refundRetryPending: false,
              refundNextRetryAt: admin.firestore.FieldValue.delete(),
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            }).catch(() => { });
          }
          return "final_failed";
        }

        try {
          const refund = await razorpay.payments.refund(paymentId, {
            amount: Math.round(amountPaise),
            speed: "normal",
            notes: {
              reason: "queued_retry",
              bookingId: bookingId || "",
              retryCount: String(Number(tx.refundRetryCount || 0) + 1),
            },
          });

          await db.runTransaction(async (t) => {
            const txSnap = await t.get(txDoc.ref);
            if (!txSnap.exists) {
              return;
            }

            let bookingRef = null;
            let bookingSnap = null;
            if (bookingId) {
              bookingRef = db.collection("bookings").doc(bookingId);
              bookingSnap = await t.get(bookingRef);
            }

            t.update(txDoc.ref, {
              status: "refund_initiated",
              paymentStatus: "refund_initiated",
              refundId: refund.id,
              refundGatewayStatus: refund.status || "created",
              refundRetryPending: false,
              refundFailReason: admin.firestore.FieldValue.delete(),
              refundNextRetryAt: admin.firestore.FieldValue.delete(),
              refundRetryCount: admin.firestore.FieldValue.increment(1),
              refundInitiatedAt: admin.firestore.FieldValue.serverTimestamp(),
              refundLastAttemptAt: admin.firestore.FieldValue.serverTimestamp(),
              refundLastAttemptSpeed: "normal",
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });

            if (bookingSnap && bookingSnap.exists) {
              t.update(bookingRef, {
                paymentStatus: "refund_initiated",
                refundId: refund.id,
                refundRetryPending: false,
                refundFailReason: admin.firestore.FieldValue.delete(),
                refundNextRetryAt: admin.firestore.FieldValue.delete(),
                refundInitiatedAt: admin.firestore.FieldValue.serverTimestamp(),
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
              });
            }
          });

          return "success";
        } catch (retryError) {
          const reason = extractRefundFailureReason(retryError);
          const keepQueued = isInsufficientRefundBalanceReason(reason);
          const nextRetryAt = keepQueued ? buildRefundRetryTimestamp(30) : null;

          await db.runTransaction(async (t) => {
            const txSnap = await t.get(txDoc.ref);
            if (!txSnap.exists) {
              return;
            }

            let bookingRef = null;
            let bookingSnap = null;
            if (bookingId) {
              bookingRef = db.collection("bookings").doc(bookingId);
              bookingSnap = await t.get(bookingRef);
            }

            t.update(txDoc.ref, {
              status: "refund_failed",
              paymentStatus: "refund_failed",
              refundFailReason: reason,
              refundRetryPending: keepQueued,
              refundRetryCount: admin.firestore.FieldValue.increment(1),
              refundLastAttemptAt: admin.firestore.FieldValue.serverTimestamp(),
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
              ...(keepQueued
                ? { refundNextRetryAt: nextRetryAt }
                : { refundNextRetryAt: admin.firestore.FieldValue.delete() }),
            });

            if (bookingSnap && bookingSnap.exists) {
              t.update(bookingRef, {
                paymentStatus: "refund_failed",
                refundFailReason: reason,
                refundRetryPending: keepQueued,
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
                ...(keepQueued
                  ? { refundNextRetryAt: nextRetryAt }
                  : { refundNextRetryAt: admin.firestore.FieldValue.delete() }),
              });
            }
          });

          if (!keepQueued) {
            await logSystemIssue({
              category: "refund_failed",
              severity: "high",
              referenceId: txDoc.id,
              referenceDisplayId: tx.displayId || null,
              referenceType: "transaction",
              title: "Automated Gateway Refund Failed",
              description: `Refund failed permanently after retries. Reason: ${reason}`,
              metadata: {
                bookingId,
                amountPaise,
                paymentId,
                error: reason,
              },
            });
          }

          return keepQueued ? "queued" : "final_failed";
        }
      })
    );

    for (const res of results) {
      if (res === "success") retriedSuccess += 1;
      else if (res === "queued") retriedQueued += 1;
      else if (res === "final_failed") retriedFinalFailed += 1;
    }

    console.log(
      `[retryQueuedRefunds] Finished: success=${retriedSuccess}, queued=${retriedQueued}, failed=${retriedFinalFailed}`
    );
}

async function runReleaseHeldEarnings() {
    const db = getDb();
    const batchSize = 200;
    const maxDurationMs = 50 * 1000;
    const startTime = Date.now();
    let lastDoc = null;
    let releasedCount = 0;
    let failedCount = 0;

    while ((Date.now() - startTime) < maxDurationMs) {
      let query = db
        .collection("earnings")
        .where("status", "==", "held")
        .where("availableAt", "<=", admin.firestore.Timestamp.now())
        .orderBy("availableAt", "asc");

      if (lastDoc) {
        query = query.startAfter(lastDoc);
      }

      const snap = await query.limit(batchSize).get();
      if (snap.empty) {
        break;
      }

      lastDoc = snap.docs[snap.docs.length - 1];

      const results = await Promise.all(
        snap.docs.map(async (doc) => {
          try {
            let released = false;
            await db.runTransaction(async (transaction) => {
              const eSnap = await transaction.get(doc.ref);
              if (!eSnap.exists) {
                return;
              }

              const earning = eSnap.data() || {};
              if (earning.status !== "held") {
                return;
              }

              const caregiverId = earning.caregiverId;
              const netPaise = Number(earning.netPaise || 0);

              let currentHeld = 0;
              let caregiverRef = null;

              if (caregiverId) {
                caregiverRef = db.collection("servicePersonnel").doc(caregiverId);
                const caregiverSnap = await transaction.get(caregiverRef);
                if (caregiverSnap.exists) {
                  currentHeld = Number(caregiverSnap.data()?.heldPaise || 0);
                }
              }

              transaction.update(doc.ref, {
                status: "available",
                releasedAt: admin.firestore.FieldValue.serverTimestamp(),
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
              });

              if (caregiverRef) {
                transaction.set(
                  caregiverRef,
                  {
                    heldPaise: Math.max(0, currentHeld - netPaise),
                    availablePaise: admin.firestore.FieldValue.increment(netPaise),
                    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
                  },
                  { merge: true }
                );
              }

              released = true;
            });

            return released ? "released" : "skipped";
          } catch (err) {
            console.error(`[releaseHeldEarnings] Error releasing earning ${doc.id}:`, err);
            return "failed";
          }
        })
      );

      for (const res of results) {
        if (res === "released") releasedCount++;
        else if (res === "failed") failedCount++;
      }

      if (snap.docs.length < batchSize) {
        break;
      }
    }

    if ((Date.now() - startTime) >= maxDurationMs) {
      console.warn("[releaseHeldEarnings] Time budget reached before processing all docs; next run will continue.");
    }

    console.log(`[releaseHeldEarnings] done released=${releasedCount} failed=${failedCount}`);
    return null;
}

async function runReconcilePendingPayouts() {
    const db = getDb();
    const keyId = RAZORPAYX_KEY_ID.value();
    const keySecret = RAZORPAYX_KEY_SECRET.value();

    const cutoff = new Date(Date.now() - 60 * 60 * 1000);
    const snap = await db
      .collection("payoutRequests")
      .where("status", "==", "processing")
      .where("createdAt", "<=", admin.firestore.Timestamp.fromDate(cutoff))
      .get();

    console.log(
      `[reconcilePendingPayouts] Found ${snap.size} processing payout requests older than 60m`
    );

    let reconciledCount = 0;
    let failedCount = 0;

    for (const doc of snap.docs) {
      try {
        const data = doc.data() || {};
        const razorpayxPayoutId = data.razorpayxPayoutId;

        let payoutEntity = null;
        if (razorpayxPayoutId) {
          payoutEntity = await razorpayxFetch(
            `/payouts/${razorpayxPayoutId}`,
            { method: "GET" },
            keyId,
            keySecret
          );
        } else {
          payoutEntity = await razorpayxFetch(
            `/payouts?reference_id=${doc.id}`,
            { method: "GET" },
            keyId,
            keySecret
          );
          if (Array.isArray(payoutEntity?.items) && payoutEntity.items.length > 0) {
            payoutEntity = payoutEntity.items[0];
          }
        }

        if (!payoutEntity || !payoutEntity.status) {
          console.warn(`[reconcilePendingPayouts] Could not fetch payout entity for ${doc.id}`);
          continue;
        }

        const pStatus = payoutEntity.status;
        let targetStatus = null;
        let failureReason = null;
        let settledAt = null;

        if (pStatus === "processed") {
          targetStatus = "paid";
          settledAt = payoutEntity.processed_at
            ? admin.firestore.Timestamp.fromMillis(payoutEntity.processed_at * 1000)
            : admin.firestore.FieldValue.serverTimestamp();
        } else if (pStatus === "failed" || pStatus === "rejected" || pStatus === "cancelled") {
          targetStatus = "failed";
          failureReason =
            payoutEntity.status_details?.reason ||
            payoutEntity.failure_reason ||
            `RazorpayX payout status: ${pStatus}`;
        } else if (pStatus === "reversed") {
          targetStatus = "reversed";
          failureReason =
            payoutEntity.status_details?.reason ||
            payoutEntity.failure_reason ||
            "RazorpayX payout reversed";
        }

        if (targetStatus) {
          const res = await updatePayoutRequestStatus(
            db,
            doc.ref,
            targetStatus,
            failureReason,
            settledAt
          );
          if (res.updated) {
            reconciledCount++;
          }
        }
      } catch (err) {
        failedCount++;
        console.error(`[reconcilePendingPayouts] Error reconciling payout request ${doc.id}:`, err);
      }
    }

    console.log(
      `[reconcilePendingPayouts] Finished reconciliation: reconciled=${reconciledCount}, failed=${failedCount}`
    );
    return null;
}

async function runDetectCaregiverNoShow() {
    const db = getDb();
    const now = new Date();
    const cutoff = new Date(now.getTime() - (30 * 60 * 1000));

    console.log("[detectCaregiverNoShow] Checking at:", now.toISOString());
    console.log("[detectCaregiverNoShow] Cutoff:", cutoff.toISOString());

    try {
      const suspectSnap = await db
        .collection("bookings")
        .where("status", "==", "confirmed")
        .where("isVerifiedComplete", "==", false)
        .where("date", "<=", admin.firestore.Timestamp.fromDate(now))
        .get();

      if (suspectSnap.empty) {
        console.log("[detectCaregiverNoShow] No suspect bookings");
        return;
      }

      console.log(`[detectCaregiverNoShow] Checking ${suspectSnap.size} bookings`);

      const creds = getRazorpayCredentials();
      const keyId = creds.keyId;
      const keySecret = creds.keySecret;

      const Razorpay = require("razorpay");
      const razorpay = new Razorpay({
        key_id: keyId,
        key_secret: keySecret,
      });

      await Promise.all(
        suspectSnap.docs.map(async (bookingDoc) => {
          const booking = bookingDoc.data();

          try {
            let bookingDateTime = null;
            const dateField = booking.date;
            const startTimeField = booking.startTime;
            const timeField = booking.startTimeString || booking.time;

            if (startTimeField?.toDate) {
              bookingDateTime = startTimeField.toDate();
            } else if (startTimeField instanceof Date) {
              bookingDateTime = startTimeField;
            } else if (typeof startTimeField === "string") {
              const parsed = new Date(startTimeField);
              if (!Number.isNaN(parsed.getTime())) {
                bookingDateTime = parsed;
              }
            }

            if (!bookingDateTime && dateField && timeField) {
              let dateObj;
              if (dateField?.toDate) {
                dateObj = dateField.toDate();
              } else if (typeof dateField === "string") {
                dateObj = new Date(dateField);
              }

              if (dateObj && !Number.isNaN(dateObj.getTime())) {
                const timeStr = String(timeField).trim();
                const timeMatch = timeStr.match(/(\d{1,2}):(\d{2})\s*(AM|PM)?/i);
                if (timeMatch) {
                  let hours = parseInt(timeMatch[1], 10);
                  const mins = parseInt(timeMatch[2], 10);
                  const meridiem = (timeMatch[3] || "").toUpperCase();

                  if (meridiem === "PM" && hours !== 12) hours += 12;
                  if (meridiem === "AM" && hours === 12) hours = 0;

                  bookingDateTime = new Date(dateObj);
                  bookingDateTime.setHours(hours, mins, 0, 0);
                }
              }
            }

            if (!bookingDateTime) return;

            const noShowTime = new Date(bookingDateTime.getTime() + (30 * 60 * 1000));
            if (now < noShowTime) return;

            let claimed = false;
            await db.runTransaction(async (tx) => {
              const freshSnap = await tx.get(bookingDoc.ref);
              if (!freshSnap.exists) return;
              const freshData = freshSnap.data() || {};
              if (
                freshData.status !== "confirmed" ||
                freshData.noShowProcessing === true ||
                freshData.noShowDetectedAt
              ) {
                return;
              }
              tx.update(bookingDoc.ref, {
                noShowProcessing: true,
                noShowProcessingAt: admin.firestore.FieldValue.serverTimestamp(),
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
              });
              claimed = true;
            });

            if (!claimed) {
              console.log(`[detectCaregiverNoShow] Booking ${bookingDoc.id} already claimed by another run, skipping`);
              return;
            }

            console.log(`[detectCaregiverNoShow] No-show detected: ${bookingDoc.id}`);

            let refundId = null;
            let refundAmountPaise = 0;
            const transactionId = booking.transactionId;

            if (transactionId && booking.paymentStatus === "paid") {
              const txRef = db.collection("transactions").doc(transactionId);
              const txSnap = await txRef.get();

              if (txSnap.exists) {
                const tx = txSnap.data();
                const totalPaid = Number(tx.amount || 0);
                refundAmountPaise = totalPaid;

                try {
                  const refund = await razorpay.payments.refund(tx.providerPaymentId, {
                    amount: totalPaid,
                    speed: "optimum",
                    notes: {
                      reason: "caregiver_noshow",
                      bookingId: bookingDoc.id,
                    },
                  });

                  refundId = refund.id;

                  await txRef.update({
                    status: "refund_initiated",
                    paymentStatus: "refund_initiated",
                    refundId: refund.id,
                    refundAmount: totalPaid,
                    refundAmountDisplay: parseFloat((totalPaid / 100).toFixed(2)),
                    cancellationFee: 0,
                    cancellationFeeDisplay: 0,
                    platformFee: 0,
                    platformFeeDisplay: 0,
                    refundReason: "caregiver_noshow",
                    refundInitiatedAt: admin.firestore.FieldValue.serverTimestamp(),
                    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
                  });
                } catch (e) {
                  console.error("[detectCaregiverNoShow] Refund failed:", e);
                  await txRef.update({
                    status: "refund_failed",
                    paymentStatus: "refund_failed",
                    refundFailReason: e.message || "refund_failed",
                    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
                  });
                  refundId = "FAILED";
                }
              }
            }

            await bookingDoc.ref.update({
              status: "caregiver_noshow",
              paymentStatus: refundAmountPaise > 0 ? "refund_initiated" : booking.paymentStatus,
              noShowDetectedAt: admin.firestore.FieldValue.serverTimestamp(),
              refundId,
              refundAmount: refundAmountPaise,
              refundAmountDisplay: parseFloat((refundAmountPaise / 100).toFixed(2)),
              refundReason: "caregiver_noshow",
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });

            if (booking.userId) {
              await sendPushNotification(
                booking.userId,
                "Caregiver no-show reported",
                "Your booking was flagged as caregiver no-show and is being handled.",
                "noshow_reported",
                bookingDoc.id
              );
            }

            await logSystemIssue({
              category: "caregiver_noshow",
              severity: "critical",
              referenceId: bookingDoc.id,
              referenceDisplayId: booking.displayId || null,
              referenceType: "booking",
              title: "Caregiver No-Show Auto-Detected",
              description: `Caregiver failed to arrive within 30 minutes of scheduled start time (${booking.time || ""}).`,
              metadata: {
                caregiverId: booking.servicePersonnelId || booking.caregiverId,
                caregiverName: booking.servicePersonnelName || null,
                refundId,
                refundAmountPaise,
                detectedBy: "system_cron",
              },
            });

            console.log(`[detectCaregiverNoShow] Processed: ${bookingDoc.id}, refundId: ${refundId}`);
          } catch (bookingError) {
            console.error(`[detectCaregiverNoShow] Error for ${bookingDoc.id}:`, bookingError);
          }
        })
      );
    } catch (error) {
      console.error("[detectCaregiverNoShow] Fatal:", error);
      throw error;
    }
}

async function runCleanupExpiredNotifications() {
    const db = getDb();
    const now = admin.firestore.Timestamp.now();

    const expiredSnap = await db
      .collectionGroup("notifications")
      .where("expiresAt", "<=", now)
      .get();

    if (expiredSnap.empty) {
      console.log("[cleanupExpiredNotifications] Deleted 0 docs");
      return null;
    }

    let totalDeleted = 0;
    const docs = expiredSnap.docs;
    for (let i = 0; i < docs.length; i += 500) {
      const chunk = docs.slice(i, i + 500);
      const batch = db.batch();
      for (const doc of chunk) {
        batch.delete(doc.ref);
      }
      await batch.commit();
      totalDeleted += chunk.length;
    }

    console.log(`[cleanupExpiredNotifications] Deleted ${totalDeleted} docs`);
    return null;
}

async function runResetDailyAvailability() {
    const db = getDb();
    const yesterdayIst = new Date(Date.now() + (5.5 * 60 * 60 * 1000) - (24 * 60 * 60 * 1000));
    const yesterdayStr = `${yesterdayIst.getUTCFullYear()}-${String(yesterdayIst.getUTCMonth() + 1).padStart(2, "0")}-${String(yesterdayIst.getUTCDate()).padStart(2, "0")}`;

    const snap = await db
      .collection("servicePersonnel")
      .where("isAvailableOverrideDate", "==", yesterdayStr)
      .get();

    if (snap.empty) {
      return null;
    }

    const chunkSize = 200;
    for (let i = 0; i < snap.docs.length; i += chunkSize) {
      const batch = db.batch();
      const chunk = snap.docs.slice(i, i + chunkSize);

      for (const doc of chunk) {
        batch.update(doc.ref, {
          isAvailable: true,
          isAvailableOverrideDate: null,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });

        batch.set(
          db.collection("users").doc(doc.id),
          {
            isAvailable: true,
            isAvailableOverrideDate: null,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      }

      await batch.commit();
    }

    console.log(`[resetDailyAvailability] Reset ${snap.size} caregivers`);
    return null;
}

async function runCleanupPastUnavailableDates() {
    const db = getDb();
    const nowIst = new Date(Date.now() + (5.5 * 60 * 60 * 1000));
    const todayStr = `${nowIst.getUTCFullYear()}-${String(nowIst.getUTCMonth() + 1).padStart(2, "0")}-${String(nowIst.getUTCDate()).padStart(2, "0")}`;

    const caregiversSnap = await db
      .collection("servicePersonnel")
      .where("unavailableDates", "!=", null)
      .limit(500)
      .get();

    let cleaned = 0;
    for (const caregiver of caregiversSnap.docs) {
      const dates = Array.isArray(caregiver.data().unavailableDates)
        ? caregiver.data().unavailableDates
        : [];

      const futureOnly = dates.filter((d) => typeof d === "string" && d >= todayStr);
      if (futureOnly.length !== dates.length) {
        await Promise.all([
          caregiver.ref.update({
            unavailableDates: futureOnly,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          }),
          db.collection("users").doc(caregiver.id).set(
            {
              unavailableDates: futureOnly,
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            },
            { merge: true }
          ),
        ]);
        cleaned += 1;
      }
    }

    console.log(`[cleanupPastUnavailableDates] Cleaned ${cleaned} caregivers`);
    return null;
}

async function runComputeLandingStats() {
    const db = getDb();

    const [certifiedCompanionsSnap, completedBookingsSnap, personnelRatingSnap] =
      await Promise.all([
        db
          .collection("users")
          .where("isApproved", "==", true)
          .count()
          .get(),
        db.collection("bookings").where("status", "==", "completed").get(),
        db.collection("servicePersonnel").get(),
      ]);

    const familyIds = new Set();
    let hoursOfCompanionship = 0;
    for (const doc of completedBookingsSnap.docs) {
      const data = doc.data();
      if (data.userId) familyIds.add(data.userId);
      const match = typeof data.duration === "string"
        ? data.duration.match(/(\d+(\.\d+)?)/)
        : null;
      if (match) hoursOfCompanionship += parseFloat(match[1]);
    }

    let ratingSum = 0;
    let ratingCount = 0;
    for (const doc of personnelRatingSnap.docs) {
      const rating = doc.data().rating;
      if (typeof rating === "number" && rating > 0) {
        ratingSum += rating;
        ratingCount += 1;
      }
    }
    const familyRating = ratingCount > 0
      ? Math.round((ratingSum / ratingCount) * 10) / 10
      : 0;

    const stats = {
      familiesServed: familyIds.size,
      certifiedCompanions: certifiedCompanionsSnap.data().count,
      hoursOfCompanionship: Math.round(hoursOfCompanionship),
      familyRating,
      computedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    await db.collection("config").doc("landingStats").set(stats, { merge: true });
    console.log("[computeLandingStats] Wrote stats:", stats);
    return null;
}

// ---------------------------------------------------------------------------
// Scheduled caregiver account deletion (see lib/account_deletion.js).
// Hourly executor: deletion becomes POSSIBLE after the notice period, but only
// runs once bookings and money obligations are clear. Anything still pending
// simply postpones execution to a later run; overdue cases raise one admin
// issue instead of wedging silently.
// ---------------------------------------------------------------------------
async function executeCaregiverDeletion(db, uid) {
  const userRef = db.collection("users").doc(uid);
  const personnelRef = db.collection("servicePersonnel").doc(uid);

  // Capture the signup email BEFORE anonymization - the whitelist entry is
  // keyed by it and must go with the account.
  const userSnap = await userRef.get();
  const originalEmail = normalizeWhitelistEmail(userSnap.data()?.email);

  const nowTs = admin.firestore.FieldValue.serverTimestamp();
  const userPatch = userAnonymizationPatch(uid, nowTs);
  // Didit session ids are vendor-held PII; the anonymized account keeps none.
  userPatch.kyc = admin.firestore.FieldValue.delete();
  const personnelPatch = personnelAnonymizationPatch(uid, nowTs);

  let executed = false;
  await db.runTransaction(async (tx) => {
    const fresh = await tx.get(personnelRef);
    if (!fresh.exists || (fresh.data() || {}).deletionStatus !== "scheduled") {
      return; // Cancelled (or executed) between query and transaction.
    }
    tx.set(userRef, userPatch, { merge: true });
    tx.set(personnelRef, personnelPatch, { merge: true });
    executed = true;
  });

  if (!executed) return false;

  try {
    if (originalEmail) {
      await db.collection("whitelisted_partners").doc(originalEmail).delete();
    }
  } catch (e) {
    console.warn(`[processScheduledCaregiverDeletions] whitelist removal skipped for ${uid}:`, e?.message || e);
  }

  try {
    await admin
      .storage()
      .bucket()
      .file(`profile_images/${uid}.jpg`)
      .delete({ ignoreNotFound: true });
  } catch (e) {
    console.warn(`[processScheduledCaregiverDeletions] storage cleanup skipped for ${uid}:`, e?.message || e);
  }

  try {
    await admin.auth().deleteUser(uid);
  } catch (e) {
    if (e?.code !== "auth/user-not-found") {
      // Docs are already anonymized (deletionStatus: "deleted"), so this never
      // retries - flag loudly for manual Auth-console cleanup instead.
      console.error(`[processScheduledCaregiverDeletions] CRITICAL: Auth delete failed for ${uid}:`, e?.message || e);
    }
  }

  console.log(`[processScheduledCaregiverDeletions] Executed deletion for ${uid}`);
  return true;
}

async function processScheduledDeletionForCaregiver(db, uid, nowMs) {
  const personnelRef = db.collection("servicePersonnel").doc(uid);
  const personnelSnap = await personnelRef.get();
  if (!personnelSnap.exists) return;
  const personnel = personnelSnap.data() || {};
  if (personnel.deletionStatus !== "scheduled") return;

  const scheduledAtMs = personnel.deletionScheduledAt?.toDate
    ? personnel.deletionScheduledAt.toDate().getTime()
    : Number(personnel.deletionScheduledAt || 0);

  // T-1 reminder, sent exactly once; never gates execution.
  if (shouldSendDeletionReminder(scheduledAtMs, nowMs, personnel.deletionReminderSentAt)) {
    const dateLabel = new Date(scheduledAtMs).toISOString().slice(0, 10);
    await sendPushNotification(
      uid,
      "Account deletion tomorrow",
      `Your account is scheduled for permanent deletion on ${dateLabel}. ` +
        "After that you will not be able to log in. " +
        "Cancel from your profile before then if this is a mistake.",
      "account_deletion"
    );
    await personnelRef.set(
      {
        deletionReminderSentAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  }

  const [activeAsPersonnel, activeAsLegacy, processingPayoutsSnap] = await Promise.all([
    db
      .collection("bookings")
      .where("servicePersonnelId", "==", uid)
      .where("status", "in", DELETION_BLOCKING_BOOKING_STATUSES)
      .limit(1)
      .get(),
    db
      .collection("bookings")
      .where("caregiverId", "==", uid)
      .where("status", "in", DELETION_BLOCKING_BOOKING_STATUSES)
      .limit(1)
      .get(),
    db
      .collection("payoutRequests")
      .where("caregiverId", "==", uid)
      .where("status", "==", "processing")
      .limit(1)
      .get(),
  ]);

  const payoutDetails = personnel.payoutDetails || {};
  const decision = evaluateDeletionExecution({
    scheduledAtMs,
    nowMs,
    activeBookingCount: activeAsPersonnel.size + activeAsLegacy.size,
    heldPaise: personnel.heldPaise,
    availablePaise: personnel.availablePaise,
    processingPayoutCount: processingPayoutsSnap.size,
    hasVerifiedPayoutDetails:
      payoutDetails.verified === true && Boolean(personnel.razorpayxFundAccountId),
  });

  const scheduledDateLabel = Number.isFinite(scheduledAtMs) && scheduledAtMs > 0
    ? new Date(scheduledAtMs).toISOString().slice(0, 10)
    : "unknown";

  switch (decision.action) {
    case "wait_date":
    case "wait_bookings":
    case "wait_earnings_hold":
    case "wait_payout":
      // Notice expired but obligations remain (or payout in flight) - raise one
      // admin issue after the grace period instead of wedging silently.
      if (
        isDeletionOverdue(scheduledAtMs, nowMs) &&
        !personnel.deletionOverdueIssueAt
      ) {
        await logSystemIssue({
          category: "caregiver_deletion_overdue",
          severity: "high",
          referenceId: uid,
          referenceType: "caregiver",
          title: `Scheduled deletion overdue for caregiver ${uid}`,
          description:
            `Deletion was scheduled for ${scheduledDateLabel} but is still blocked ` +
            `(${decision.action}). Requires manual follow-up.`,
          metadata: { blockedBy: decision.action },
        });
        await personnelRef.set(
          {
            deletionOverdueIssueAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      }
      return;
    case "auto_payout":
      // Drain the remaining balance (minimum threshold bypassed) - execution
      // resumes on a later run once the payout settles.
      console.log(`[processScheduledCaregiverDeletions] Auto-withdrawing final balance for ${uid}`);
      try {
        await createPayoutRequestCore(db, uid, { bypassMinBalance: true });
      } catch (err) {
        // e.g. aggregate balance exists but no withdrawable earnings rows -
        // money-state drift a human must reconcile.
        await logSystemIssue({
          category: "caregiver_deletion_auto_payout_failed",
          severity: "high",
          referenceId: uid,
          referenceType: "caregiver",
          title: `Final auto-payout failed for caregiver ${uid}`,
          description: `Scheduled deletion (${scheduledDateLabel}) could not withdraw the remaining balance: ${err?.message || err}`,
          metadata: { code: err?.code || null },
        });
      }
      return;
    case "escalate_payout_details":
      // Money is on the ledger but there is nowhere to send it.
      if (!personnel.deletionOverdueIssueAt) {
        await logSystemIssue({
          category: "caregiver_deletion_payout_details",
          severity: "high",
          referenceId: uid,
          referenceType: "caregiver",
          title: `Cannot auto-withdraw for deleting caregiver ${uid}`,
          description:
            `Deletion scheduled for ${scheduledDateLabel}; payout details are unverified ` +
            "so the final balance cannot be sent. Contact the caregiver or reconcile manually.",
        });
        await personnelRef.set(
          {
            deletionOverdueIssueAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      }
      return;
    case "execute":
      await executeCaregiverDeletion(db, uid);
      return;
    default:
      console.warn(`[processScheduledCaregiverDeletions] Unknown action ${decision.action} for ${uid}`);
  }
}

async function runProcessScheduledCaregiverDeletions() {
    const db = getDb();
    const nowMs = Date.now();

    const snap = await db
      .collection("servicePersonnel")
      .where("deletionStatus", "==", "scheduled")
      .get();

    if (snap.empty) {
      console.log("[processScheduledCaregiverDeletions] No scheduled deletions");
      return;
    }

    console.log(`[processScheduledCaregiverDeletions] Found ${snap.size} scheduled deletion(s)`);

    for (const doc of snap.docs) {
      try {
        await processScheduledDeletionForCaregiver(db, doc.id, nowMs);
      } catch (err) {
        // One bad caregiver must not block the rest of the queue.
        console.error(`[processScheduledCaregiverDeletions] Failed for ${doc.id}:`, err);
      }
    }
}

/**
 * Runs a group of independent maintenance tasks concurrently so a single
 * failure is logged without blocking or failing sibling tasks.
 */
async function runTaskBatch(jobName, tasks) {
  const results = await Promise.allSettled(tasks.map((t) => t.fn()));
  results.forEach((res, idx) => {
    if (res.status === "rejected") {
      console.error(`[${jobName}] Task "${tasks[idx].name}" failed:`, res.reason);
    }
  });
}

// ---------------------------------------------------------------------------
// Consolidated Cloud Scheduler jobs (3 total -> fits GCP's 3 free jobs/month).
// ---------------------------------------------------------------------------

exports.frequentMaintenance = onSchedule(
  {
    schedule: "every 10 minutes",
    timeZone: "Asia/Kolkata",
    region: "asia-south1",
    timeoutSeconds: 180,
    secrets: [
      RAZORPAY_KEY_ID_LIVE,
      RAZORPAY_KEY_SECRET_LIVE,
      RAZORPAY_KEY_ID_TEST,
      RAZORPAY_KEY_SECRET_TEST,
      RAZORPAYX_KEY_ID,
      RAZORPAYX_KEY_SECRET,
    ],
  },
  async () => {
    await runTaskBatch("frequentMaintenance", [
      { name: "cleanupExpiredPayments", fn: runCleanupExpiredPayments },
      { name: "detectCaregiverNoShow", fn: runDetectCaregiverNoShow },
      { name: "retryQueuedRefunds", fn: runRetryQueuedRefunds },
      { name: "reconcilePendingPayouts", fn: runReconcilePendingPayouts },
    ]);
  }
);

exports.hourlyMaintenance = onSchedule(
  {
    // App Engine cron requires the plural form ("every 1 hours").
    schedule: "every 1 hours",
    timeZone: "Asia/Kolkata",
    region: "asia-south1",
    timeoutSeconds: 180,
    secrets: [RAZORPAYX_KEY_ID, RAZORPAYX_KEY_SECRET, RAZORPAYX_ACCOUNT_NUMBER],
  },
  async () => {
    await runTaskBatch("hourlyMaintenance", [
      { name: "releaseHeldEarnings", fn: runReleaseHeldEarnings },
      { name: "processScheduledCaregiverDeletions", fn: runProcessScheduledCaregiverDeletions },
    ]);
  }
);

exports.dailyMaintenance = onSchedule(
  {
    // 18:30 UTC == 00:00 IST (midnight India Standard Time).
    schedule: "30 18 * * *",
    timeZone: "UTC",
    region: "asia-south1",
    timeoutSeconds: 180,
  },
  async () => {
    await runTaskBatch("dailyMaintenance", [
      { name: "resetDailyAvailability", fn: runResetDailyAvailability },
      { name: "cleanupPastUnavailableDates", fn: runCleanupPastUnavailableDates },
      { name: "cleanupExpiredNotifications", fn: runCleanupExpiredNotifications },
      { name: "computeLandingStats", fn: runComputeLandingStats },
    ]);
  }
);
