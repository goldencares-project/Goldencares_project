const {
  admin,
  getDb,
  onCall,
  HttpsError,
} = require("./common");

exports.checkWhitelistStatus = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    const { email } = request.data;

    if (!email || typeof email !== "string") {
      throw new HttpsError("invalid-argument", "A valid email is required.");
    }

    const normalizedEmail = email.trim().toLowerCase();
    const doc = await getDb()
      .collection("whitelisted_partners")
      .doc(normalizedEmail)
      .get();
    const data = doc.exists ? (doc.data() || {}) : null;
    const isActive = data?.isActive;
    const isEnabled = data?.isEnabled;

    const isWhitelisted = doc.exists && (
      isActive === true ||
      isEnabled === true ||
      (typeof isActive !== "boolean" && typeof isEnabled !== "boolean")
    );

    return { isWhitelisted };
  }
);

exports.deleteUserAccount = onCall(
  {
    enforceAppCheck: true,
    cors: true,
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Login required");
    }

    const uid = request.auth.uid;
    const authTimeSeconds = Number(request.auth.token?.auth_time || 0);
    const nowSeconds = Math.floor(Date.now() / 1000);
    const maxAuthAgeSeconds = 10 * 60;
    if (!authTimeSeconds || (nowSeconds - authTimeSeconds) > maxAuthAgeSeconds) {
      throw new HttpsError(
        "failed-precondition",
        "Please re-authenticate before deleting your account"
      );
    }

    const db = getDb();
    const userRef = db.collection("users").doc(uid);
    const personnelRef = db.collection("servicePersonnel").doc(uid);

    const activeStatuses = ["confirmed", "upcoming", "in_progress", "completion_requested"];
    const [userSnap, personnelSnap, bookingsAsUser, bookingsAsCaregiver, bookingsAsCaregiverLegacy] = await Promise.all([
      userRef.get(),
      personnelRef.get(),
      db
        .collection("bookings")
        .where("userId", "==", uid)
        .where("status", "in", activeStatuses)
        .limit(1)
        .get(),
      db
        .collection("bookings")
        .where("servicePersonnelId", "==", uid)
        .where("status", "in", activeStatuses)
        .limit(1)
        .get(),
      db
        .collection("bookings")
        .where("caregiverId", "==", uid)
        .where("status", "in", activeStatuses)
        .limit(1)
        .get(),
    ]);

    const role = String(userSnap.data()?.role || "").trim().toLowerCase();
    if (role === "admin") {
      throw new HttpsError("permission-denied", "Admin accounts cannot be deleted with this endpoint");
    }

    if (!bookingsAsUser.empty || !bookingsAsCaregiver.empty || !bookingsAsCaregiverLegacy.empty) {
      throw new HttpsError("failed-precondition", "Cannot delete account with active bookings");
    }

    const nowTs = admin.firestore.FieldValue.serverTimestamp();
    const anonymizedEmail = `deleted_${uid}@anon.local`;
    const batch = db.batch();

    batch.set(
      userRef,
      {
        name: "Deleted User",
        email: anonymizedEmail,
        phone: null,
        fcmToken: null,
        profileImage: null,
        emergencyContacts: [],
        address: "",
        street: "",
        city: "",
        state: "",
        pincode: "",
        latitude: null,
        longitude: null,
        isActive: false,
        role: "deleted",
        deletedAt: nowTs,
        updatedAt: nowTs,
      },
      { merge: true }
    );

    if (personnelSnap.exists) {
      batch.set(
        personnelRef,
        {
          name: "Deleted User",
          email: anonymizedEmail,
          phone: null,
          imageUrl: "",
          isActive: false,
          isAvailable: false,
          isOnline: false,
          deletedAt: nowTs,
          updatedAt: nowTs,
        },
        { merge: true }
      );
    }

    await batch.commit();

    try {
      await admin
        .storage()
        .bucket()
        .file(`profile_images/${uid}.jpg`)
        .delete({ ignoreNotFound: true });
    } catch (e) {
      console.warn("[deleteUserAccount] storage cleanup skipped:", e?.message || e);
    }

    try {
      await admin.auth().deleteUser(uid);
    } catch (e) {
      if (e?.code !== "auth/user-not-found") {
        console.error("[deleteUserAccount] auth delete failed:", e?.message || e);
        throw new HttpsError("internal", "Failed to complete account deletion");
      }
    }

    return {
      success: true,
      deletedAt: new Date().toISOString(),
    };
  }
);
