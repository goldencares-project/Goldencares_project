/**
 * Caregiver scheduled account deletion.
 *
 * Flow (pure rules live in lib/account_deletion.js):
 *   scheduleCaregiverDeletion    - caregiver self-service; unbookable
 *                                  immediately, earliest execution after
 *                                  NOTICE_PERIOD_DAYS
 *   cancelCaregiverDeletion      - caregiver self-service undo
 *   adminCancelCaregiverDeletion - support override, audit-logged
 *
 * Execution itself is intentionally NOT a callable: the hourly executor in
 * src/scheduled.js deletes only once bookings and money obligations are clear.
 * A callable would race in-flight payouts, and the 10-minute re-auth window
 * its requester expects can't hold for 15 days.
 */

const {
  admin,
  getDb,
  onCall,
  HttpsError,
  sendPushNotification,
} = require("./common");
const { computeScheduledDeletionAtMs } = require("../lib/account_deletion");
const { getAdminContext, writeAdminAuditLog } = require("./admin");

const DELETION_NOTIFICATION_TYPE = "account_deletion";

function assertFreshAuth(request) {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Login required");
  }
  const authTimeSeconds = Number(request.auth.token?.auth_time || 0);
  const nowSeconds = Math.floor(Date.now() / 1000);
  const maxAuthAgeSeconds = 10 * 60;
  if (!authTimeSeconds || (nowSeconds - authTimeSeconds) > maxAuthAgeSeconds) {
    throw new HttpsError(
      "failed-precondition",
      "Please re-authenticate before managing account deletion"
    );
  }
}

async function requireCaregiver(db, uid) {
  const userSnap = await db.collection("users").doc(uid).get();
  const role = String(userSnap.data()?.role || "").trim().toLowerCase();
  if (role !== "caregiver") {
    throw new HttpsError(
      "permission-denied",
      "Only caregiver accounts support scheduled deletion"
    );
  }
  const personnelSnap = await db.collection("servicePersonnel").doc(uid).get();
  if (!personnelSnap.exists) {
    throw new HttpsError("failed-precondition", "Caregiver profile not found");
  }
  return personnelSnap;
}

function scheduledAtIso(personnelData) {
  const ts = personnelData?.deletionScheduledAt;
  return ts?.toDate ? ts.toDate().toISOString() : null;
}

// Shared by the self-service and admin cancel paths. Restores availability;
// the caregiver can toggle it off again if they were mid-vacation.
async function cancelDeletionInTransaction(db, uid) {
  const personnelRef = db.collection("servicePersonnel").doc(uid);
  const userRef = db.collection("users").doc(uid);
  const nowTs = admin.firestore.FieldValue.serverTimestamp();

  await db.runTransaction(async (tx) => {
    const fresh = await tx.get(personnelRef);
    const data = fresh.exists ? fresh.data() || {} : {};
    if (data.deletionStatus !== "scheduled") {
      throw new HttpsError(
        "failed-precondition",
        "No scheduled account deletion to cancel"
      );
    }

    tx.set(
      personnelRef,
      {
        deletionStatus: admin.firestore.FieldValue.delete(),
        deletionRequestedAt: admin.firestore.FieldValue.delete(),
        deletionScheduledAt: admin.firestore.FieldValue.delete(),
        deletionReminderSentAt: admin.firestore.FieldValue.delete(),
        deletionOverdueIssueAt: admin.firestore.FieldValue.delete(),
        isAvailable: true,
        updatedAt: nowTs,
      },
      { merge: true }
    );
    // Mirror the availability flip (dual-written field, see availability_provider).
    tx.set(userRef, { isAvailable: true, updatedAt: nowTs }, { merge: true });
  });
}

exports.scheduleCaregiverDeletion = onCall(
  { enforceAppCheck: false, cors: true },
  async (request) => {
    assertFreshAuth(request);
    const uid = request.auth.uid;
    const feedback = String(request.data?.feedback || "").trim().slice(0, 500);
    const db = getDb();
    const personnelSnap = await requireCaregiver(db, uid);

    const existingStatus = personnelSnap.data()?.deletionStatus;
    if (existingStatus === "scheduled") {
      // Idempotent: never push the date out on repeat requests.
      return { scheduledAt: scheduledAtIso(personnelSnap.data()) };
    }

    const scheduledAtMs = computeScheduledDeletionAtMs(Date.now());
    const nowTs = admin.firestore.FieldValue.serverTimestamp();
    const scheduledTs = admin.firestore.Timestamp.fromMillis(scheduledAtMs);
    const personnelRef = db.collection("servicePersonnel").doc(uid);
    const userRef = db.collection("users").doc(uid);

    await db.runTransaction(async (tx) => {
      const fresh = await tx.get(personnelRef);
      if (!fresh.exists) {
        throw new HttpsError("failed-precondition", "Caregiver profile not found");
      }
      if ((fresh.data() || {}).deletionStatus === "scheduled") {
        return; // Lost a race with a concurrent schedule; keep the first date.
      }

      tx.set(
        personnelRef,
        {
          deletionStatus: "scheduled",
          deletionRequestedAt: nowTs,
          deletionScheduledAt: scheduledTs,
          ...(feedback ? { deletionFeedback: feedback } : {}),
          // Unbookable immediately - existing bookings are honored, but every
          // matching/assignment path excludes them from here on (gates in
          // src/caregiver_pool.js and src/bookings.js enforce this server-side).
          isAvailable: false,
          isOnline: false,
          updatedAt: nowTs,
        },
        { merge: true }
      );
      tx.set(
        userRef,
        {
          deletionStatus: "scheduled",
          deletionScheduledAt: scheduledTs,
          ...(feedback ? { deletionFeedback: feedback } : {}),
          isAvailable: false,
          updatedAt: nowTs,
        },
        { merge: true }
      );
    });

    const scheduledDateLabel = new Date(scheduledAtMs).toISOString().slice(0, 10);
    await sendPushNotification(
      uid,
      "Account deletion scheduled",
      `Your account is scheduled for permanent deletion on ${scheduledDateLabel}. ` +
        "You will stop receiving new bookings now; existing bookings are unaffected. " +
        "You can cancel from your profile until then.",
      DELETION_NOTIFICATION_TYPE
    );

    console.log(`[scheduleCaregiverDeletion] uid=${uid} scheduledAt=${scheduledDateLabel}`);
    return { scheduledAt: new Date(scheduledAtMs).toISOString() };
  }
);

exports.cancelCaregiverDeletion = onCall(
  { enforceAppCheck: false, cors: true },
  async (request) => {
    assertFreshAuth(request);
    const uid = request.auth.uid;
    const db = getDb();
    await requireCaregiver(db, uid);

    await cancelDeletionInTransaction(db, uid);

    await sendPushNotification(
      uid,
      "Account deletion cancelled",
      "Your account deletion has been cancelled. You can receive new bookings again.",
      DELETION_NOTIFICATION_TYPE
    );

    console.log(`[cancelCaregiverDeletion] uid=${uid}`);
    return { cancelled: true };
  }
);

exports.adminCancelCaregiverDeletion = onCall(
  { enforceAppCheck: true, cors: true },
  async (request) => {
    const adminContext = await getAdminContext(request);
    const uid = String(request.data?.personnelId || "").trim();
    if (!uid) {
      throw new HttpsError("invalid-argument", "personnelId is required");
    }
    const db = getDb();

    const personnelSnap = await db.collection("servicePersonnel").doc(uid).get();
    const previous = personnelSnap.exists ? personnelSnap.data() || {} : {};
    if (previous.deletionStatus !== "scheduled") {
      throw new HttpsError(
        "failed-precondition",
        "No scheduled account deletion to cancel"
      );
    }

    await cancelDeletionInTransaction(db, uid);

    await sendPushNotification(
      uid,
      "Account deletion cancelled",
      "Your account deletion has been cancelled by support. You can receive new bookings again.",
      DELETION_NOTIFICATION_TYPE
    );

    await writeAdminAuditLog({
      request,
      adminContext,
      actionCategory: "caregiver_deletion_cancelled",
      targetEntityId: uid,
      targetEntityType: "servicePersonnel",
      previousState: {
        deletionStatus: "scheduled",
        deletionScheduledAt: scheduledAtIso(previous),
      },
      newState: { deletionStatus: null },
    });

    console.log(`[adminCancelCaregiverDeletion] uid=${uid} admin=${adminContext.email}`);
    return { cancelled: true };
  }
);
