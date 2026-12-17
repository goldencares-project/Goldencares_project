const {
  admin,
  getDb,
  onCall,
  HttpsError,
  normalizePhone,
  phonesMatch,
} = require("./common");

// Web clients do not run App Check.
const CALL_OPTIONS = { enforceAppCheck: false, cors: true };

async function writeActivationLog(uid, entry) {
  await getDb().collection("users").doc(uid).collection("activationLogs").doc().set({
    at: Date.now(),
    event: entry.event,
    detail: entry.detail || "",
    email: entry.email || null,
    phone: entry.phone || null,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
}

function activationState(data) {
  const state = data?.activation || {};
  return {
    emailVerified: state.emailVerified === true,
    phoneVerified: state.phoneVerified === true,
    complete: state.complete === true,
  };
}

async function markStepComplete(uid, step, userSnap) {
  const userRef = getDb().collection("users").doc(uid);
  const data = userSnap.data() || {};
  const current = activationState(data);
  const patch = {
    ...(data.activation || {}),
    [step === "email" ? "emailVerified" : "phoneVerified"]: true,
  };
  if (step === "email") patch.emailVerifiedAt = admin.firestore.FieldValue.serverTimestamp();
  if (step === "phone") patch.phoneVerifiedAt = admin.firestore.FieldValue.serverTimestamp();

  const next = {
    emailVerified: step === "email" ? true : current.emailVerified,
    phoneVerified: step === "phone" ? true : current.phoneVerified,
  };
  next.complete = next.emailVerified && next.phoneVerified;
  patch.complete = next.complete;
  if (next.complete) patch.completedAt = admin.firestore.FieldValue.serverTimestamp();

  await userRef.update({
    activation: patch,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  return next;
}

exports.activationGetStatus = onCall(CALL_OPTIONS, async (request) => {
  if (!request.auth?.uid) throw new HttpsError("unauthenticated", "Login required");
  const snap = await getDb().collection("users").doc(request.auth.uid).get();
  if (!snap.exists) throw new HttpsError("permission-denied", "Account is not registered");
  return {
    ...activationState(snap.data()),
    // Useful for the UI: Firebase's own email flag is authoritative before the
    // callable below writes it into the activation map.
    firebaseEmailVerified: request.auth.token?.email_verified === true,
  };
});

/**
 * Email verification uses Firebase Auth's built-in verification link, exactly
 * like the original app: the client sends it with sendEmailVerification(), the
 * user opens it, the web route applies the oobCode, and the refreshed ID token
 * carries email_verified. No OTP is generated or stored here.
 */
exports.activationVerifyEmail = onCall(CALL_OPTIONS, async (request) => {
  if (!request.auth?.uid) throw new HttpsError("unauthenticated", "Login required");
  if (request.auth.token?.email_verified !== true) {
    throw new HttpsError("failed-precondition", "Open the verification link in your email first.");
  }
  const userRef = getDb().collection("users").doc(request.auth.uid);
  const userSnap = await userRef.get();
  if (!userSnap.exists) throw new HttpsError("permission-denied", "Account is not registered");
  const data = userSnap.data() || {};
  const tokenEmail = String(request.auth.token?.email || "").trim().toLowerCase();
  const profileEmail = String(data.email || "").trim().toLowerCase();
  if (tokenEmail && profileEmail && tokenEmail !== profileEmail) {
    throw new HttpsError("permission-denied", "The verified email does not match this account.");
  }
  const next = await markStepComplete(request.auth.uid, "email", userSnap);
  await writeActivationLog(request.auth.uid, { event: "EMAIL_LINK_VERIFIED", email: tokenEmail || profileEmail });
  return { ok: true, ...next };
});

/**
 * Mobile OTP is delivered by Firebase Phone Auth. After the user enters the
 * SMS code, the client links that phone credential to the signed-in account;
 * a fresh ID token then carries `phone_number`, which is what we verify here.
 */
exports.activationVerifyPhone = onCall(CALL_OPTIONS, async (request) => {
  if (!request.auth?.uid) throw new HttpsError("unauthenticated", "Login required");
  const userRef = getDb().collection("users").doc(request.auth.uid);
  const userSnap = await userRef.get();
  if (!userSnap.exists) throw new HttpsError("permission-denied", "Account is not registered");

  const submittedPhone = normalizePhone(request.data?.phone);
  const tokenPhone = normalizePhone(request.auth.token?.phone_number);
  if (!submittedPhone) throw new HttpsError("invalid-argument", "Enter a valid mobile number.");
  if (!tokenPhone) {
    throw new HttpsError("failed-precondition", "Verify the mobile code before continuing.");
  }
  if (!phonesMatch(submittedPhone, tokenPhone)) {
    throw new HttpsError("permission-denied", "The verified mobile number does not match.");
  }

  await userRef.update({ phone: submittedPhone, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
  const next = await markStepComplete(request.auth.uid, "phone", userSnap);
  await writeActivationLog(request.auth.uid, { event: "PHONE_OTP_VERIFIED", phone: submittedPhone });
  return { ok: true, ...next };
});

// Pure helper exposed for unit tests; not a callable.
exports.__testing = { activationState };
