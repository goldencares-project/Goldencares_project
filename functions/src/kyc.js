const fs = require("fs");
const path = require("path");
const { DOMParser } = require("@xmldom/xmldom");
const { SignedXml } = require("xml-crypto");
const {
  admin,
  getDb,
  onCall,
  HttpsError,
  crypto,
  requireActiveUser,
} = require("./common");
const {
  getAdminContext,
  writeAdminAuditLog,
} = require("./admin");

const CALL_OPTIONS = { enforceAppCheck: false, cors: true };
const ADMIN_CALL_OPTIONS = { enforceAppCheck: false, cors: true };
const XMLDSIG_NS = "http://www.w3.org/2000/09/xmldsig#";
const UIDAI_CERT = fs.readFileSync(
  path.join(__dirname, "..", "certs", "uidai_offline_publickey_2026.cer"),
  "utf8",
).replace(/\r/g, "");
const UIDAI_CERT_FINGERPRINT = "E0304B9E61EE3640ECDDAE2DB417F2E2678F57DBC2826C2F86AC5C04F277DF";

const CONSENT_VERSION = "kyc-masked-aadhaar-v1";
const MAX_XML_BYTES = 2 * 1024 * 1024;
const MAX_PDF_BYTES = 10 * 1024 * 1024;
const STORAGE_BUCKET = admin.storage().bucket("golden-care-d4863.firebasestorage.app");

function decodeBase64(value, label, maxBytes) {
  const text = String(value || "");
  if (!text || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) {
    throw new HttpsError("invalid-argument", `${label} is not a valid base64 file.`);
  }
  const buffer = Buffer.from(text, "base64");
  if (!buffer.length || buffer.length > maxBytes) {
    throw new HttpsError("invalid-argument", `${label} must be between 1 byte and ${Math.round(maxBytes / 1024 / 1024)}MB.`);
  }
  return buffer;
}

function normalizeName(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function normalizeDob(value) {
  const raw = String(value || "").trim();
  let match = raw.match(/^(\d{2})[-\/](\d{2})[-\/](\d{4})$/);
  if (match) return `${match[3]}-${match[2]}-${match[1]}`;
  match = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : "";
}

function normalizeGender(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (["m", "male"].includes(raw)) return "M";
  if (["f", "female"].includes(raw)) return "F";
  if (["t", "transgender", "other"].includes(raw)) return "T";
  return "";
}

// UIDAI referenceId = last 4 Aadhaar digits followed by a 17-digit timestamp.
function aadhaarLastDigit(referenceId) {
  const ref = String(referenceId || "");
  const lastFour = ref.slice(0, 4);
  if (!/^\d{4}$/.test(lastFour)) return null;
  return Number(lastFour[3]);
}

/**
 * UIDAI: SHA256(SHA256(value + shareCode)) repeated `lastDigit` times, with
 * one repetition when the last digit is 0. Hex digests are compared as hex
 * text, exactly as published in the offline e-KYC XML attributes.
 */
function uidaiHash(value, shareCode, lastDigit) {
  const repeat = lastDigit === 0 ? 1 : lastDigit;
  let digest = crypto.createHash("sha256").update(`${value}${shareCode}`, "utf8").digest("hex");
  digest = crypto.createHash("sha256").update(digest, "utf8").digest("hex");
  for (let i = 0; i < repeat; i += 1) {
    digest = crypto.createHash("sha256").update(digest, "utf8").digest("hex");
  }
  return digest;
}

function verifyUidaiSignature(xml) {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) {
    throw new HttpsError("invalid-argument", "XML with embedded entities is not accepted.");
  }
  let doc;
  try {
    doc = new DOMParser({ errorHandler: () => {} }).parseFromString(xml, "text/xml");
  } catch {
    throw new HttpsError("invalid-argument", "The e-KYC XML could not be parsed.");
  }
  const signature = doc.getElementsByTagNameNS(XMLDSIG_NS, "Signature")[0];
  if (!signature) throw new HttpsError("invalid-argument", "The e-KYC XML has no digital signature.");
  if (doc.getElementsByTagNameNS(XMLDSIG_NS, "Signature").length !== 1) {
    throw new HttpsError("invalid-argument", "The e-KYC XML must contain exactly one signature.");
  }

  let cert;
  try {
    cert = new crypto.X509Certificate(UIDAI_CERT);
  } catch {
    throw new HttpsError("internal", "UIDAI certificate is not configured correctly.");
  }
  const now = Date.now();
  if (now < Date.parse(cert.validFrom) || now > Date.parse(cert.validTo)) {
    throw new HttpsError("failed-precondition", "The configured UIDAI certificate is outside its validity period.");
  }
  if (cert.fingerprint256.replace(/:/g, "").toUpperCase() !== UIDAI_CERT_FINGERPRINT) {
    throw new HttpsError("internal", "UIDAI certificate fingerprint does not match the pinned value.");
  }

  const verifier = new SignedXml();
  verifier.publicCert = UIDAI_CERT;
  verifier.keyInfoProvider = {
    getKey: () => UIDAI_CERT,
    getKeyInfo: () => "",
  };
  try {
    verifier.loadSignature(signature);
    const references = verifier.getReferences();
    if (!references.length || references.some((ref) => ref.uri && ref.uri !== "" && !ref.uri.startsWith("#"))) {
      throw new Error("Signature does not cover the whole document");
    }
    if (!verifier.checkSignature(xml)) {
      throw new Error("Signature mismatch");
    }
  } catch {
    throw new HttpsError("invalid-argument", "UIDAI signature verification failed. Use a genuine Offline e-KYC XML.");
  }

  const poi = doc.getElementsByTagName("Poi")[0];
  if (!poi) throw new HttpsError("invalid-argument", "The e-KYC XML is missing identity fields.");
  return {
    referenceId: doc.documentElement?.getAttribute?.("referenceId") || "",
    name: poi.getAttribute("name") || "",
    dob: poi.getAttribute("dob") || "",
    gender: poi.getAttribute("gender") || "",
    emailHash: poi.getAttribute("e") || "",
    mobileHash: poi.getAttribute("m") || "",
  };
}

function kycSummary(userData, personnelData) {
  const value = personnelData?.kyc || userData?.kyc || {};
  return {
    status: value.status || "not_started",
    provider: value.provider || null,
    verifiedAt: value.verifiedAt || null,
    reviewReason: value.reviewReason || null,
    extracted: value.extracted || null,
    documentPath: value.documentPath || null,
    documentSha256: value.documentSha256 || null,
    consent: value.consent || null,
    updatedAt: value.updatedAt || null,
  };
}

async function kycLogs(uid) {
  const snap = await getDb()
    .collection("servicePersonnel").doc(uid).collection("kycLogs")
    .orderBy("at", "desc").limit(50).get();
  if (!snap.empty) return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
  const fallback = await getDb()
    .collection("users").doc(uid).collection("kycLogs")
    .orderBy("at", "desc").limit(50).get();
  return fallback.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
}

async function writeKycLog(uid, event, detail = {}) {
  const record = { at: Date.now(), event, detail, createdAt: admin.firestore.FieldValue.serverTimestamp() };
  await Promise.all([
    getDb().collection("servicePersonnel").doc(uid).collection("kycLogs").doc().set(record),
    getDb().collection("users").doc(uid).collection("kycLogs").doc().set(record),
  ]);
}

async function applyKycDecision(uid, approved, reason = "") {
  const now = admin.firestore.FieldValue.serverTimestamp();
  const status = approved ? "verified" : "rejected";
  const kycPatch = {
    status,
    reviewReason: approved ? null : reason || "Rejected by admin review",
    reviewedAt: now,
    updatedAt: now,
  };
  const userRef = getDb().collection("users").doc(uid);
  const personnelRef = getDb().collection("servicePersonnel").doc(uid);
  const [userSnap, personnelSnap] = await Promise.all([userRef.get(), personnelRef.get()]);
  const user = userSnap.data() || {};
  const personnel = personnelSnap.data() || {};
  const email = String(user.email || personnel.email || "").trim().toLowerCase();
  await Promise.all([
    userRef.set({ kyc: { ...(user.kyc || {}), ...kycPatch }, isApproved: approved, idVerified: approved, updatedAt: now }, { merge: true }),
    personnelRef.set({ kyc: { ...(personnel.kyc || {}), ...kycPatch }, isApproved: approved, idVerified: approved, updatedAt: now }, { merge: true }),
  ]);
  if (approved && email) {
    await getDb().collection("whitelisted_partners").doc(email).set({
      email,
      isActive: true,
      isEnabled: true,
      source: "kyc-auto",
      verifiedAt: now,
      updatedAt: now,
    }, { merge: true });
  }
  return { email, status };
}

exports.submitCaregiverKyc = onCall(CALL_OPTIONS, async (request) => {
  const { uid, data: user } = await requireActiveUser(request, { role: "caregiver" });
  if (request.data?.consent !== true || request.data?.consentVersion !== CONSENT_VERSION) {
    throw new HttpsError("failed-precondition", "Read and accept the Aadhaar data consent before uploading.");
  }

  const pdf = decodeBase64(request.data?.maskedAadhaarBase64, "Masked Aadhaar PDF", MAX_PDF_BYTES);
  if (pdf.subarray(0, 5).toString("latin1") !== "%PDF-") {
    throw new HttpsError("invalid-argument", "The masked Aadhaar file must be a PDF.");
  }
  const xmlBuffer = decodeBase64(request.data?.ekycXmlBase64, "Offline e-KYC XML", MAX_XML_BYTES);
  const xml = xmlBuffer.toString("utf8").replace(/^\uFEFF/, "");
  const shareCode = String(request.data?.shareCode || "");
  if (!shareCode) throw new HttpsError("invalid-argument", "Enter the share code you used to download the XML.");

  const verifiedXml = verifyUidaiSignature(xml);
  const lastDigit = aadhaarLastDigit(verifiedXml.referenceId);
  if (lastDigit === null) throw new HttpsError("invalid-argument", "The XML referenceId is missing the Aadhaar last-4 prefix.");

  const email = String(request.auth.token?.email || user.email || "").trim().toLowerCase();
  const rawEmail = String(request.auth.token?.email || user.email || "").trim();
  const phone = String(user.phone || "");
  const emailHashTarget = String(verifiedXml.emailHash || "").toLowerCase();
  const emailMatch = [email, rawEmail].some(
    (candidate) => candidate && uidaiHash(candidate, shareCode, lastDigit).toLowerCase() === emailHashTarget,
  );
  const expectedMobileHash = uidaiHash(phone.replace(/\D/g, "").slice(-10), shareCode, lastDigit);
  const mobileMatch = expectedMobileHash.toLowerCase() === String(verifiedXml.mobileHash || "").toLowerCase();

  const submittedName = String(request.data?.fullName || user.name || user.full_name || "");
  const submittedDob = normalizeDob(request.data?.dob || user.dob);
  const submittedGender = normalizeGender(request.data?.gender || user.gender);
  const xmlDob = normalizeDob(verifiedXml.dob);
  const xmlGender = normalizeGender(verifiedXml.gender);
  const nameMatch = Boolean(normalizeName(submittedName)) && normalizeName(submittedName) === normalizeName(verifiedXml.name);
  const dobMatch = Boolean(xmlDob) && xmlDob === submittedDob;
  const genderMatch = Boolean(xmlGender) && xmlGender === submittedGender;

  const failures = [];
  if (!emailMatch) failures.push("email_hash_mismatch");
  if (!mobileMatch) failures.push("mobile_hash_mismatch");
  if (!nameMatch) failures.push("name_mismatch");
  if (!dobMatch) failures.push("dob_mismatch");
  if (!genderMatch) failures.push("gender_mismatch");

  const now = Date.now();
  const timestamp = new Date(now).toISOString().replace(/[:.]/g, "-");
  const documentPath = `kyc/${uid}/masked-aadhaar-${timestamp}.pdf`;
  const file = STORAGE_BUCKET.file(documentPath);
  await file.save(pdf, {
    contentType: "application/pdf",
    metadata: {
      metadata: {
        uid,
        source: "caregiver-kyc",
        sha256: crypto.createHash("sha256").update(pdf).digest("hex"),
      },
    },
  });

  const extracted = {
    name: verifiedXml.name,
    dob: xmlDob,
    gender: xmlGender,
    aadhaarLast4: verifiedXml.referenceId.slice(0, 4),
  };
  const consent = { version: CONSENT_VERSION, acceptedAt: now, storedDocument: documentPath };
  const approved = failures.length === 0;
  const kyc = {
    status: approved ? "verified" : "needs_review",
    provider: "uidai-offline-ekyc",
    verifiedAt: approved ? now : null,
    reviewReason: approved ? null : failures.join(", "),
    extracted,
    documentPath,
    documentSha256: crypto.createHash("sha256").update(pdf).digest("hex"),
    consent,
    updatedAt: now,
  };

  const userRef = getDb().collection("users").doc(uid);
  const personnelRef = getDb().collection("servicePersonnel").doc(uid);
  await Promise.all([
    userRef.set({
      kyc,
      name: submittedName || user.name || null,
      dob: submittedDob || null,
      gender: submittedGender || null,
      isApproved: approved,
      idVerified: approved,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true }),
    personnelRef.set({
      kyc,
      name: submittedName || user.name || null,
      dob: submittedDob || null,
      gender: submittedGender || null,
      isApproved: approved,
      idVerified: approved,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true }),
  ]);

  if (approved && email) {
    await getDb().collection("whitelisted_partners").doc(email).set({
      email,
      isActive: true,
      isEnabled: true,
      source: "kyc-auto",
      verifiedAt: now,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });
  }

  await writeKycLog(uid, approved ? "AUTO_VERIFIED" : "NEEDS_REVIEW", {
    provider: "uidai-offline-ekyc",
    checks: { emailMatch, mobileMatch, nameMatch, dobMatch, genderMatch },
    failures,
    documentPath,
  });

  return {
    ok: true,
    status: kyc.status,
    autoApproved: approved,
    reviewReason: kyc.reviewReason,
    extracted,
  };
});

exports.getCaregiverKyc = onCall(CALL_OPTIONS, async (request) => {
  const { uid, data: user } = await requireActiveUser(request, { role: "caregiver" });
  const personnelSnap = await getDb().collection("servicePersonnel").doc(uid).get();
  const personnel = personnelSnap.exists ? personnelSnap.data() : {};
  const summary = kycSummary(user, personnel);
  let documentUrl = null;
  if (summary.documentPath) {
    try {
      [documentUrl] = await STORAGE_BUCKET.file(summary.documentPath).getSignedUrl({
        action: "read",
        expires: Date.now() + 15 * 60 * 1000,
      });
    } catch { /* keep null if Storage is unavailable */ }
  }
  return { ...summary, logs: await kycLogs(uid), documentUrl };
});

exports.adminListKyc = onCall(ADMIN_CALL_OPTIONS, async (request) => {
  await getAdminContext(request);
  const snap = await getDb().collection("servicePersonnel").limit(500).get();
  const items = [];
  for (const doc of snap.docs) {
    const personnel = doc.data() || {};
    if (!personnel.kyc || personnel.kyc.status === "not_started") continue;
    const userSnap = await getDb().collection("users").doc(doc.id).get().catch(() => null);
    const user = userSnap?.exists ? userSnap.data() : {};
    items.push({
      id: doc.id,
      name: personnel.name || user.name || "",
      email: user.email || personnel.email || "",
      phone: user.phone || personnel.phone || "",
      isApproved: personnel.isApproved === true || user.isApproved === true,
      ...kycSummary(user, personnel),
    });
  }
  return { items: items.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""))) };
});

exports.adminGetKycDocument = onCall(ADMIN_CALL_OPTIONS, async (request) => {
  const adminCtx = await getAdminContext(request);
  const uid = String(request.data?.uid || "").trim();
  if (!uid) throw new HttpsError("invalid-argument", "A caregiver id is required.");
  const [userSnap, personnelSnap] = await Promise.all([
    getDb().collection("users").doc(uid).get(),
    getDb().collection("servicePersonnel").doc(uid).get(),
  ]);
  const summary = kycSummary(userSnap.exists ? userSnap.data() : {}, personnelSnap.exists ? personnelSnap.data() : {});
  if (!summary.documentPath) throw new HttpsError("not-found", "No KYC document was uploaded.");
  let documentUrl = null;
  try {
    [documentUrl] = await admin.storage().bucket().file(summary.documentPath).getSignedUrl({
      action: "read",
      expires: Date.now() + 15 * 60 * 1000,
    });
  } catch {
    throw new HttpsError("internal", "Could not create a download link for the document.");
  }
  await writeAdminAuditLog({
    request,
    adminContext: adminCtx,
    actionCategory: "KYC_DOCUMENT_VIEW",
    targetEntityId: uid,
    targetEntityType: "caregiver_kyc",
    previousState: null,
    newState: { documentPath: summary.documentPath },
  });
  return { ...summary, documentUrl, logs: await kycLogs(uid) };
});

exports.adminReviewKyc = onCall(ADMIN_CALL_OPTIONS, async (request) => {
  const adminCtx = await getAdminContext(request);
  const uid = String(request.data?.uid || "").trim();
  const decision = String(request.data?.decision || "");
  if (!uid || !["approve", "reject"].includes(decision)) {
    throw new HttpsError("invalid-argument", "Provide a caregiver id and an approve/reject decision.");
  }
  const reason = String(request.data?.reason || "").trim();
  const beforeSnap = await getDb().collection("users").doc(uid).get();
  const before = kycSummary(beforeSnap.exists ? beforeSnap.data() : {}, {});
  await applyKycDecision(uid, decision === "approve", reason);
  await writeKycLog(uid, decision === "approve" ? "ADMIN_APPROVED" : "ADMIN_REJECTED", { reason, by: adminCtx.email });
  await writeAdminAuditLog({
    request,
    adminContext: adminCtx,
    actionCategory: "KYC_REVIEW",
    targetEntityId: uid,
    targetEntityType: "caregiver_kyc",
    previousState: before,
    newState: { status: decision === "approve" ? "verified" : "rejected", reason },
  });
  return { ok: true, status: decision === "approve" ? "verified" : "rejected" };
});

// Exported for local unit tests.
exports.__testing = { uidaiHash, normalizeDob, normalizeGender, aadhaarLastDigit, verifyUidaiSignature };
