const {
  admin,
  getDb,
  onCall,
  HttpsError,
} = require("./common");
const { getAdminContext } = require("./admin");

async function hasStrictAdminSession(request) {
  try {
    await getAdminContext(request);
    return true;
  } catch {
    return false;
  }
}

exports.createNotification = onCall(
  {
    enforceAppCheck: true,
    cors: true,
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Authentication required.");
    }

    const { targetUserId, title, body, type, targetId, collection } = request.data;

    if (!targetUserId || !title || !body) {
      throw new HttpsError(
        "invalid-argument",
        "targetUserId, title, and body are required."
      );
    }

    const allowedCollections = ["users", "servicePersonnel"];
    const col = allowedCollections.includes(collection) ? collection : "users";

    const callerUid = request.auth.uid;
    const callerDoc = await getDb().collection("users").doc(callerUid).get();
    const callerRole = callerDoc.exists ? callerDoc.data().role : null;
    const callerIsAdmin =
      callerRole === "admin" && (await hasStrictAdminSession(request));

    if (!callerIsAdmin) {
      if (!targetId || typeof targetId !== "string") {
        throw new HttpsError(
          "permission-denied",
          "Non-admin notifications must reference a booking."
        );
      }

      const bookingDoc = await getDb().collection("bookings").doc(targetId).get();
      if (!bookingDoc.exists) {
        throw new HttpsError(
          "not-found",
          "Booking not found for notification target."
        );
      }

      const booking = bookingDoc.data() || {};
      if (booking.userId !== callerUid && booking.servicePersonnelId !== callerUid) {
        throw new HttpsError(
          "permission-denied",
          "You are not authorized to send this notification."
        );
      }
    }

    const docRef = getDb()
      .collection(col)
      .doc(targetUserId)
      .collection("notifications")
      .doc();

    await docRef.set({
      id: docRef.id,
      userId: targetUserId,
      title,
      body,
      type: type || "system",
      targetId: targetId || null,
      isRead: false,
      timestamp: admin.firestore.FieldValue.serverTimestamp(),
    });

    return { success: true, notificationId: docRef.id };
  }
);

exports.markNotificationRead = onCall(
  {
    enforceAppCheck: true,
    cors: true,
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Login required");
    }

    const notificationId = request.data?.notificationId;
    if (!notificationId || typeof notificationId !== "string") {
      throw new HttpsError("invalid-argument", "notificationId required");
    }

    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7);

    await getDb()
      .collection("users")
      .doc(request.auth.uid)
      .collection("notifications")
      .doc(notificationId)
      .update({
        isRead: true,
        readAt: admin.firestore.FieldValue.serverTimestamp(),
        expiresAt: admin.firestore.Timestamp.fromDate(expiresAt),
      });

    return { success: true };
  }
);

exports.markNotificationsRead = onCall(
  {
    enforceAppCheck: true,
    cors: true,
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Login required");
    }

    const rawIds = request.data?.notificationIds || (request.data?.notificationId ? [request.data.notificationId] : []);
    if (!Array.isArray(rawIds) || rawIds.length === 0) {
      throw new HttpsError("invalid-argument", "notificationIds required");
    }

    const collection = request.data?.collection === 'servicePersonnel' ? 'servicePersonnel' : 'users';
    const uid = request.auth.uid;
    const db = getDb();

    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7);

    try {
      const chunkSize = 200;
      for (let i = 0; i < rawIds.length; i += chunkSize) {
        const chunk = rawIds.slice(i, i + chunkSize);
        const batch = db.batch();
        for (const id of chunk) {
          if (!id || typeof id !== 'string') continue;
          const ref = db.collection(collection).doc(uid).collection('notifications').doc(id);
          batch.set(ref, {
            isRead: true,
            readAt: admin.firestore.FieldValue.serverTimestamp(),
            expiresAt: admin.firestore.Timestamp.fromDate(expiresAt),
          }, { merge: true });
        }
        await batch.commit();
      }
      return { success: true, updated: rawIds.length };
    } catch (err) {
      console.error('[markNotificationsRead] Error:', err);
      throw new HttpsError('internal', 'Failed to mark notifications read');
    }
  }
);
