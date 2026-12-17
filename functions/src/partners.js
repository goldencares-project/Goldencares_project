const { onRequest } = require("firebase-functions/v2/https");
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");

const { getDb } = require("./common");
const { getAdminContext } = require("./admin");

// ─────────────────────────────────────────────────────────────────────────────
// Partner Whitelist Endpoint
//
// Was previously co-located in src/didit.js; moved here when the Didit KYC
// integration was removed in favour of the admin-panel approval flow.
// ─────────────────────────────────────────────────────────────────────────────
exports.whitelistPartnerEmail = onRequest(
  {
    cors: true,
  },
  async (req, res) => {
    try {
      const bearer = /^Bearer\s+(.+)$/i.exec(String(req.headers?.authorization || ""));
      if (!bearer) {
        return res.status(401).json({ error: "Admin sign-in required" });
      }

      let decodedToken;
      try {
        decodedToken = await admin.auth().verifyIdToken(bearer[1], true);
      } catch {
        return res.status(401).json({ error: "Invalid or expired admin session" });
      }

      try {
        await getAdminContext({
          auth: { uid: decodedToken.uid, token: decodedToken },
        });
      } catch {
        return res.status(403).json({ error: "Admin session required" });
      }

      const rawEmail = req.query.email || req.body?.email || "";
      const email = rawEmail.trim().toLowerCase();
      if (!email) {
        return res.status(400).json({ error: "Email is required" });
      }

      const db = getDb();
      await db.collection("whitelisted_partners").doc(email).set(
        {
          email,
          isActive: true,
          isEnabled: true,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      logger.info("Caregiver email whitelisted successfully", { email });
      return res.json({ success: true, email, message: `Whitelisted ${email} successfully.` });
    } catch (err) {
      logger.error("Whitelist error", err);
      return res.status(500).json({ success: false, error: err.message });
    }
  }
);
