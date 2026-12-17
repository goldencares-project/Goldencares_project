const {
  admin,
  getDb,
  onCall,
  HttpsError,
  crypto,
  processBookingCancellationWithRefund,
  sendPushNotification,
  saveNotification,
  isAdminUser,
} = require("./common");

async function assertAdmin(request) {
  const context = await getAdminContext(request);
  return context.email;
}

const ROOT_ADMIN_EMAIL = "admin@goldencares.in";
const ADMIN_SESSION_MAX_AGE_SECONDS = 8 * 60 * 60;

function normalizeAdminType(value) {
  const normalized = String(value || "").trim().toLowerCase();
  if (normalized === "primary" || normalized === "secondary") {
    return normalized;
  }
  return null;
}

function requiresAdminPasswordReset(adminData, authToken) {
  const fromDoc = adminData?.mustChangePassword === true;
  const fromClaim = authToken?.passwordResetRequired === true;
  return fromDoc || fromClaim;
}

function toAdminContext(email, adminData) {
  const normalizedEmail = normalizeEmail(email);
  const normalizedType = normalizeAdminType(adminData?.adminType);
  const isRoot = normalizedEmail === ROOT_ADMIN_EMAIL;
  const adminType = isRoot ? "primary" : (normalizedType || "secondary");
  const isPrimary = adminType === "primary";

  return {
    email: normalizedEmail,
    adminType,
    isPrimary,
    isSecondary: !isPrimary,
    isRoot,
    mustChangePassword: adminData?.mustChangePassword === true,
    uid: normalizeId(adminData?.uid),
    canManageAdmins: isPrimary,
    canDeleteAccounts: isPrimary,
    canEditTransactions: false,
  };
}

async function getAdminContext(request, options = {}) {
  const allowPasswordResetRequired = options.allowPasswordResetRequired === true;
  const skipSessionCheck = options.skipSessionCheck === true;
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Login required");
  }

  const email = String(request.auth.token?.email || "").trim().toLowerCase();
  if (!email) {
    throw new HttpsError("permission-denied", "No email on auth token");
  }

  const db = getDb();
  const directDoc = await db.collection("admin_role_users").doc(email).get();
  const encodedEmail = encodeURIComponent(email);
  const encodedDoc = encodedEmail === email
    ? directDoc
    : await db.collection("admin_role_users").doc(encodedEmail).get();

  let adminData = directDoc.exists ? directDoc.data() : encodedDoc.data();
  if (!adminData) {
    // Bootstrap safety net: if the root admin's role doc was never created
    // (fresh project, wiped collection), keep the root email able to sign in.
    if (email === ROOT_ADMIN_EMAIL) {
      adminData = {
        adminType: "primary",
        isActive: true,
        mustChangePassword: false,
      };
    } else {
      throw new HttpsError("permission-denied", "Not an admin user");
    }
  } else if (adminData.isActive !== true) {
    // An explicitly deactivated doc is honored for EVERYONE including root:
    // otherwise "remove admin" on the root account would silently do nothing.
    // To fully lock out root, disable the Firebase Auth user as well.
    throw new HttpsError("permission-denied", "Admin account is deactivated");
  }

  if (!skipSessionCheck) {
    const authTimeSeconds = Number(request.auth.token?.auth_time || 0);
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (!authTimeSeconds || (nowSeconds - authTimeSeconds) > ADMIN_SESSION_MAX_AGE_SECONDS) {
      throw new HttpsError(
        "unauthenticated",
        "SESSION_EXPIRED: Admin session expired after 8 hours"
      );
    }

    const sessionDoc = await db.collection("admin_sessions").doc(email).get();
    const activeSessionId = sessionDoc.exists ? sessionDoc.data()?.sessionId : null;

    const clientSessionId = String(request.data?.sessionId || "").trim();
    const tokenSessionId = request.auth.token?.adminSessionId;
    const suppliedSessionId = clientSessionId || tokenSessionId;

    if (!suppliedSessionId || !activeSessionId || suppliedSessionId !== activeSessionId) {
      throw new HttpsError(
        "unauthenticated",
        "SESSION_SUPERSEDED: Signed in from another device or session invalid"
      );
    }
  }

  if (
    !allowPasswordResetRequired &&
    requiresAdminPasswordReset(adminData, request.auth.token)
  ) {
    throw new HttpsError(
      "failed-precondition",
      "Password update required before accessing admin actions"
    );
  }

  return toAdminContext(email, adminData);
}

async function assertPrimaryAdmin(request) {
  const ctx = await getAdminContext(request);
  if (!ctx.isPrimary) {
    throw new HttpsError(
      "permission-denied",
      "Only primary admins can perform this action"
    );
  }
  return ctx;
}

function validateAdminPassword(value) {
  const password = String(value || "");
  if (password.length < 12 || password.length > 128) {
    throw new HttpsError(
      "invalid-argument",
      "Password must be between 12 and 128 characters"
    );
  }
  if (!/[A-Z]/.test(password)) {
    throw new HttpsError(
      "invalid-argument",
      "Password must include at least one uppercase letter"
    );
  }
  if (!/[a-z]/.test(password)) {
    throw new HttpsError(
      "invalid-argument",
      "Password must include at least one lowercase letter"
    );
  }
  if (!/[0-9]/.test(password)) {
    throw new HttpsError(
      "invalid-argument",
      "Password must include at least one number"
    );
  }
  if (!/[!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?]/.test(password)) {
    throw new HttpsError(
      "invalid-argument",
      "Password must include at least one special character"
    );
  }
  return password;
}

function normalizeAuditObject(value) {
  if (value === undefined) {
    return null;
  }
  if (value === null) {
    return null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeAuditObject(item));
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value && typeof value === "object") {
    if (typeof value.toDate === "function") {
      try {
        return value.toDate().toISOString();
      } catch (_) {
        return String(value);
      }
    }

    const output = {};
    for (const [key, child] of Object.entries(value)) {
      if (child === undefined) {
        continue;
      }
      output[key] = normalizeAuditObject(child);
    }
    return output;
  }
  return value;
}

function createAuditRecord({
  request,
  adminContext,
  actionCategory,
  targetEntityId,
  targetEntityType,
  previousState,
  newState,
}) {
  return {
    adminUid: String(request.auth?.uid || adminContext?.uid || "").trim(),
    adminEmail: String(adminContext?.email || request.auth?.token?.email || "")
      .trim()
      .toLowerCase(),
    actionCategory: String(actionCategory || "UNKNOWN").trim().toUpperCase(),
    targetEntityId: String(targetEntityId || "").trim(),
    targetEntityType: String(targetEntityType || "unknown").trim().toLowerCase(),
    previousState: normalizeAuditObject(previousState),
    newState: normalizeAuditObject(newState),
    timestamp: admin.firestore.FieldValue.serverTimestamp(),
  };
}

function stripAuditInternalFields(entity) {
  const value = { ...(entity || {}) };
  delete value.updatedAt;
  delete value.createdAt;
  delete value.deletedAt;
  delete value.adminMutatedAt;
  return value;
}

function hashPiiForAudit(value) {
  const text = String(value || "").trim();
  if (!text) {
    return null;
  }
  return `sha256:${crypto.createHash("sha256").update(text.toLowerCase()).digest("hex").slice(0, 16)}`;
}

// Deleting a user anonymizes their profile doc, but audit logs persist forever
// with a FULL previousState snapshot - which silently defeated the deletion
// from a privacy standpoint. Keep accountability via salted-free SHA-256
// fingerprints (usable to correlate repeat offenders) instead of raw PII.
function redactUserPiiForAudit(entity) {
  if (!entity) {
    return entity;
  }
  const value = { ...entity };
  if (value.email !== undefined && value.email !== null) {
    value.email = hashPiiForAudit(value.email);
  }
  if (value.phone !== undefined && value.phone !== null) {
    value.phone = hashPiiForAudit(value.phone);
  }
  delete value.fcmToken;
  if ("address" in value && value.address) {
    value.address = "[redacted]";
  }
  if ("emergencyContacts" in value && value.emergencyContacts) {
    value.emergencyContacts = "[redacted]";
  }
  return value;
}

async function writeAdminAuditLog({
  request,
  adminContext,
  actionCategory,
  targetEntityId,
  targetEntityType,
  previousState,
  newState,
}) {
  const db = getDb();
  const auditRef = db.collection("admin_audit_logs").doc();
  await auditRef.set(
    createAuditRecord({
      request,
      adminContext,
      actionCategory,
      targetEntityId,
      targetEntityType,
      previousState,
      newState,
    })
  );
}

function normalizeId(value) {
  return String(value || "").trim();
}

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Admin-authored field updates bypass every client-side form, so the API is
// the last line of defense against nonsense values corrupting user records.
function validatedEmailUpdate(value) {
  const email = normalizeEmail(value);
  if (!EMAIL_PATTERN.test(email)) {
    throw new HttpsError("invalid-argument", "Invalid email address");
  }
  return email;
}

function validatedPhoneUpdate(value) {
  const text = String(value ?? "").trim();
  if (!text) {
    return "";
  }
  const digits = text.replace(/\D/g, "");
  if (digits.length < 5 || digits.length > 15) {
    throw new HttpsError("invalid-argument", "Invalid phone number");
  }
  return text;
}

function validatedRatingUpdate(value) {
  if (value === undefined || value === null || value === "") {
    throw new HttpsError("invalid-argument", "Rating must be a number between 0 and 5");
  }
  const rating = Number(value);
  if (!Number.isFinite(rating) || rating < 0 || rating > 5) {
    throw new HttpsError("invalid-argument", "Rating must be a number between 0 and 5");
  }
  return Math.round(rating * 10) / 10;
}

function generateTemporaryPassword(length = 14) {
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const lower = "abcdefghijkmnopqrstuvwxyz";
  const digits = "23456789";
  const symbols = "!@#$%^*_-";
  const all = `${upper}${lower}${digits}${symbols}`;

  const pick = (charset) => {
    const idx = crypto.randomInt(0, charset.length);
    return charset[idx];
  };

  const targetLength = Math.max(12, Number(length) || 14);
  const chars = [
    pick(upper),
    pick(lower),
    pick(digits),
    pick(symbols),
  ];

  while (chars.length < targetLength) {
    chars.push(pick(all));
  }

  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(0, i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }

  return chars.join("");
}

function sanitizeEntityType(value) {
  return String(value || "").trim().toLowerCase();
}

function safeImageExtension(contentType) {
  const normalized = String(contentType || "").trim().toLowerCase();
  if (normalized === "image/png") {
    return "png";
  }
  if (normalized === "image/webp") {
    return "webp";
  }
  if (normalized === "image/gif") {
    return "gif";
  }
  if (normalized === "image/jpeg" || normalized === "image/jpg") {
    return "jpg";
  }
  return "jpg";
}

// Clients declare their own content type, which is trivially spoofed. These
// uploads land on public-read storage, so verify the actual bytes instead.
function detectImageMimeType(bytes) {
  if (!bytes || bytes.length < 12) {
    return null;
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes[0] === 0x89 && bytes[1] === 0x50 &&
    bytes[2] === 0x4e && bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return "image/gif";
  }
  if (
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

function toMillis(value) {
  if (!value) {
    return 0;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : 0;
  }
  if (value?.toMillis && typeof value.toMillis === "function") {
    const millis = value.toMillis();
    return Number.isFinite(millis) ? millis : 0;
  }
  if (value?.toDate && typeof value.toDate === "function") {
    const date = value.toDate();
    return Number.isFinite(date?.getTime?.()) ? date.getTime() : 0;
  }
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.getTime() : 0;
}

function sortByTimelineDesc(left, right) {
  const leftMillis = Math.max(
    toMillis(left.createdAt),
    toMillis(left.updatedAt),
    toMillis(left.timestamp)
  );
  const rightMillis = Math.max(
    toMillis(right.createdAt),
    toMillis(right.updatedAt),
    toMillis(right.timestamp)
  );
  return rightMillis - leftMillis;
}

function toFiniteNumber(value) {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "string" && value.trim() === "") {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseDurationHours(value) {
  const numeric = toFiniteNumber(value);
  if (numeric !== null) {
    return numeric > 0 ? numeric : null;
  }

  const text = String(value || "").trim();
  if (!text) {
    return null;
  }
  const match = text.match(/(\d+(?:\.\d+)?)/);
  if (!match) {
    return null;
  }
  const hours = Number(match[1]);
  return Number.isFinite(hours) && hours > 0 ? hours : null;
}

function inferAmountRupees(rawAmount, tx, bookingPrice) {
  if (tx && tx.schemaVersion >= 1) {
    return rawAmount / 100;
  }
  const hasProviderOrderId = Boolean(normalizeId(tx.providerOrderId));
  const hasLegacyOrderId = Boolean(normalizeId(tx.orderId));

  if (hasProviderOrderId) {
    return rawAmount / 100;
  }
  if (!hasProviderOrderId && hasLegacyOrderId) {
    return rawAmount;
  }

  if (bookingPrice !== null && bookingPrice > 0) {
    const rupeesDistance = Math.abs(rawAmount - bookingPrice);
    const paiseDistance = Math.abs(rawAmount / 100 - bookingPrice);
    return paiseDistance < rupeesDistance ? rawAmount / 100 : rawAmount;
  }

  return rawAmount > 10000 ? rawAmount / 100 : rawAmount;
}

function inferFeeRupees(rawFee, tx, resolvedAmount) {
  if (tx && tx.schemaVersion >= 1) {
    return rawFee / 100;
  }
  const hasProviderOrderId = Boolean(normalizeId(tx.providerOrderId));
  const hasLegacyOrderId = Boolean(normalizeId(tx.orderId));

  if (hasProviderOrderId) {
    return rawFee / 100;
  }
  if (!hasProviderOrderId && hasLegacyOrderId) {
    return rawFee;
  }

  if (resolvedAmount > 0) {
    const feePercent =
      typeof tx?.platformFeePercent === "number" &&
      Number.isFinite(tx.platformFeePercent) &&
      tx.platformFeePercent > 0
        ? tx.platformFeePercent
        : 2;
    const expected = resolvedAmount * (feePercent / 100);
    const rupeesDistance = Math.abs(rawFee - expected);
    const paiseDistance = Math.abs(rawFee / 100 - expected);
    return paiseDistance < rupeesDistance ? rawFee / 100 : rawFee;
  }

  return rawFee > 10000 ? rawFee / 100 : rawFee;
}

function normalizeEarningForAdmin(id, data) {
  const earning = { ...(data || {}), id };
  for (const [key, val] of Object.entries(data || {})) {
    if (
      val &&
      (typeof val.toMillis === "function" ||
        typeof val.toDate === "function" ||
        val instanceof admin.firestore.Timestamp)
    ) {
      earning[`${key}Millis`] = toMillis(val);
    }
  }
  if (earning.createdAt && !earning.createdAtMillis)
    earning.createdAtMillis = toMillis(earning.createdAt);
  if (earning.availableAt && !earning.availableAtMillis)
    earning.availableAtMillis = toMillis(earning.availableAt);
  if (earning.updatedAt && !earning.updatedAtMillis)
    earning.updatedAtMillis = toMillis(earning.updatedAt);
  if (earning.releasedAt && !earning.releasedAtMillis)
    earning.releasedAtMillis = toMillis(earning.releasedAt);
  if (earning.reversedAt && !earning.reversedAtMillis)
    earning.reversedAtMillis = toMillis(earning.reversedAt);
  return earning;
}

function normalizePayoutForAdmin(id, data) {
  const payout = { ...(data || {}), id };
  for (const [key, val] of Object.entries(data || {})) {
    if (
      val &&
      (typeof val.toMillis === "function" ||
        typeof val.toDate === "function" ||
        val instanceof admin.firestore.Timestamp)
    ) {
      payout[`${key}Millis`] = toMillis(val);
    }
  }
  if (payout.createdAt && !payout.createdAtMillis)
    payout.createdAtMillis = toMillis(payout.createdAt);
  if (payout.settledAt && !payout.settledAtMillis)
    payout.settledAtMillis = toMillis(payout.settledAt);
  if (payout.updatedAt && !payout.updatedAtMillis)
    payout.updatedAtMillis = toMillis(payout.updatedAt);
  return payout;
}

async function batchFetchCaregiverNames(db, caregiverIds) {
  const nameMap = new Map();
  const uniqueIds = Array.from(new Set(caregiverIds)).filter(Boolean);
  const CHUNK_SIZE = 100;
  for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
    const refs = chunk.map((id) => db.collection("servicePersonnel").doc(id));
    if (refs.length > 0) {
      const snaps = await db.getAll(...refs);
      snaps.forEach((snap) => {
        if (snap.exists) {
          const d = snap.data() || {};
          const name =
            d.name ||
            d.fullName ||
            d.displayName ||
            d._user?.name ||
            d.email ||
            snap.id;
          nameMap.set(snap.id, name);
        } else {
          nameMap.set(snap.id, snap.id);
        }
      });
    }
  }
  return nameMap;
}

function getTransactionBookingId(tx) {
  return normalizeId(tx?.bookingId || tx?.referenceId);
}

function normalizeTransactionForAdmin(id, transaction, booking = null) {
  const tx = transaction || {};

  const createdAtMillis = Math.max(
    toMillis(tx.createdAt),
    toMillis(tx.updatedAt),
    toMillis(tx.timestamp)
  );

  const bookingPrice =
    toFiniteNumber(booking?.price) ??
    toFiniteNumber(booking?.amount) ??
    toFiniteNumber(booking?.totalAmount);

  const amountDisplay = toFiniteNumber(tx.amountDisplay);
  const rawAmount =
    toFiniteNumber(tx.amount) ??
    toFiniteNumber(tx.totalAmount) ??
    toFiniteNumber(tx.bookingAmount) ??
    toFiniteNumber(tx.paidAmount);

  let displayAmount = 0;
  if (amountDisplay !== null && (amountDisplay > 0 || rawAmount === null || rawAmount <= 0)) {
    displayAmount = amountDisplay;
  } else if (rawAmount !== null && rawAmount > 0) {
    displayAmount = inferAmountRupees(rawAmount, tx, bookingPrice);
  }

  const feeDisplay = toFiniteNumber(tx.platformFeeDisplay);
  const rawFee =
    toFiniteNumber(tx.platformFee) ??
    toFiniteNumber(tx.fee) ??
    toFiniteNumber(tx.serviceFee);
  let displayPlatformFee = 0;
  if (feeDisplay !== null && (feeDisplay > 0 || rawFee === null || rawFee <= 0)) {
    displayPlatformFee = feeDisplay;
  } else if (rawFee !== null && rawFee > 0) {
    displayPlatformFee = inferFeeRupees(rawFee, tx, displayAmount);
  }

  const durationHours =
    parseDurationHours(tx.durationHours) ??
    parseDurationHours(tx.serviceDurationHours) ??
    parseDurationHours(tx.hours) ??
    parseDurationHours(tx.serviceHours) ??
    parseDurationHours(tx?.metadata?.durationHours) ??
    parseDurationHours(tx?.metadata?.duration) ??
    parseDurationHours(tx.duration) ??
    parseDurationHours(booking?.durationHours) ??
    parseDurationHours(booking?.duration);

  const bookingServiceName = String(
    booking?.serviceName || booking?.serviceTitle || booking?.service || ""
  ).trim();
  const txServiceName = String(
    tx.serviceName || tx.serviceTitle || tx.service || ""
  ).trim();
  const serviceName = txServiceName || bookingServiceName;

  const txUserId = normalizeId(tx.userId || tx.familyId);
  const bookingUserId = normalizeId(booking?.userId || booking?.familyId);
  const resolvedUserId = txUserId || bookingUserId;

  const txPersonnelId = normalizeId(
    tx.servicePersonnelId || tx.caregiverId || tx.partnerId
  );
  const bookingPersonnelId = normalizeId(
    booking?.servicePersonnelId || booking?.caregiverId || booking?.partnerId
  );
  const resolvedPersonnelId = txPersonnelId || bookingPersonnelId;

  return {
    id,
    ...tx,
    bookingId: normalizeId(tx.bookingId || tx.referenceId),
    userId: resolvedUserId,
    servicePersonnelId: resolvedPersonnelId,
    serviceName,
    displayAmount,
    displayPlatformFee,
    displayDurationHours: durationHours,
    createdAtMillis,
  };
}

async function buildBookingMapForTransactions(db, transactions) {
  const bookingIds = [];
  for (const tx of transactions) {
    const bookingId = getTransactionBookingId(tx);
    if (bookingId) {
      bookingIds.push(bookingId);
    }
  }

  const uniqueIds = [...new Set(bookingIds)];
  if (uniqueIds.length === 0) {
    return new Map();
  }

  const bookingRefs = uniqueIds.map((id) => db.collection("bookings").doc(id));
  const bookingSnaps = await db.getAll(...bookingRefs);

  const map = new Map();
  for (const snap of bookingSnaps) {
    if (snap.exists) {
      map.set(snap.id, snap.data() || {});
    }
  }
  return map;
}

async function notifyUserChange(userId, title, body, type = "admin_update") {
  if (!userId) {
    return;
  }
  await sendPushNotification(userId, title, body, type, null);
}

exports.adminGetStats = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    await assertAdmin(request);
    const db = getDb();

    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const todayTimestamp = admin.firestore.Timestamp.fromDate(todayStart);

    const [
      totalBookings,
      todayBookings,
      activeBookings,
      completedBookings,
      familyUsers,
      caregivers,
      activeCaregivers,
      approvedCaregivers,
    ] = await Promise.all([
      db.collection("bookings").count().get(),
      db.collection("bookings").where("createdAt", ">=", todayTimestamp).count().get(),
      db
        .collection("bookings")
        .where("status", "in", ["confirmed", "in_progress", "completion_requested"])
        .count()
        .get(),
      db.collection("bookings").where("status", "==", "completed").count().get(),
      db.collection("users").where("role", "==", "family").count().get(),
      db.collection("servicePersonnel").count().get(),
      db
        .collection("servicePersonnel")
        .where("isAvailable", "==", true)
        .count()
        .get(),
      db.collection("users").where("isApproved", "==", true).count().get(),
    ]);

    // adminApproveCaregiver writes users.isApproved; servicePersonnel.idVerified
    // is legacy and no longer tracks approval state.
    const pendingApprovalCount = Math.max(
      0,
      caregivers.data().count - approvedCaregivers.data().count,
    );

    // Projection: revenue math touches only money/timestamp fields, but this
    // query previously pulled FULL documents (including embedded objects) for
    // every captured transaction on every dashboard load - the most expensive
    // recurring read in the panel. Swap to maintained counters/aggregations if
    // transaction volume grows past ~10k.
    const capturedTransactions = await db
      .collection("transactions")
      .where("status", "==", "captured")
      .select(
        "amountDisplay",
        "amount",
        "totalAmount",
        "bookingAmount",
        "paidAmount",
        "platformFeeDisplay",
        "platformFee",
        "fee",
        "serviceFee",
        "platformFeePercent",
        "schemaVersion",
        "providerOrderId",
        "orderId",
        "createdAt"
      )
      .get();

    let totalRevenue = 0;
    let todayRevenue = 0;
    let platformFees = 0;

    for (const doc of capturedTransactions.docs) {
      const tx = doc.data() || {};
      const normalized = normalizeTransactionForAdmin(doc.id, tx);
      const amount = Number(normalized.displayAmount || 0);
      const fee = Number(normalized.displayPlatformFee || 0);
      totalRevenue += amount;
      platformFees += fee;

      const createdAt = tx.createdAt?.toDate ? tx.createdAt.toDate() : null;
      if (createdAt && createdAt >= todayStart) {
        todayRevenue += amount;
      }
    }

    return {
      bookings: {
        total: totalBookings.data().count,
        today: todayBookings.data().count,
        active: activeBookings.data().count,
        completed: completedBookings.data().count,
      },
      users: {
        families: familyUsers.data().count,
        caregivers: caregivers.data().count,
        activeCaregivers: activeCaregivers.data().count,
        pendingApproval: pendingApprovalCount,
      },
      revenue: {
        total: totalRevenue,
        today: todayRevenue,
        platformFees,
      },
    };
  }
);

exports.adminListUsers = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    await assertAdmin(request);
    const data = request.data || {};
    const userId = normalizeId(data.userId);
    const role = typeof data.role === "string" && data.role.trim() ? data.role.trim() : null;
    const limit = Math.max(1, Math.min(Number(data.limit || 20), 100));
    const startAfterId = typeof data.startAfter === "string" ? data.startAfter : null;

    const db = getDb();

    if (userId) {
      const userSnap = await db.collection("users").doc(userId).get();
      if (!userSnap.exists) {
        return { users: [], lastId: null, hasMore: false };
      }
      const value = userSnap.data() || {};
      if (role && String(value.role || "") !== role) {
        return { users: [], lastId: null, hasMore: false };
      }
      delete value.fcmToken;
      return {
        users: [{ ...value, id: userSnap.id }],
        lastId: null,
        hasMore: false,
      };
    }

    // Do not order by createdAt at the Firestore query level because legacy
    // user records without createdAt are completely excluded by Firestore indexes.
    let query = role
      ? db.collection("users").where("role", "==", role).limit(limit)
      : db.collection("users").limit(limit);

    if (startAfterId) {
      const cursor = await db.collection("users").doc(startAfterId).get();
      if (cursor.exists) {
        query = query.startAfter(cursor);
      }
    }

    const snap = await query.get();
    const users = snap.docs.map((doc) => {
      const value = doc.data() || {};
      delete value.fcmToken;
      const createdAt =
        value.createdAt ||
        (doc.createTime ? doc.createTime.toDate().toISOString() : null);
      return { ...value, id: doc.id, createdAt };
    });

    return {
      users,
      lastId: snap.docs.length === limit ? snap.docs[snap.docs.length - 1].id : null,
      hasMore: snap.docs.length === limit,
    };
  }
);

exports.adminUpdateUser = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    const adminContext = await getAdminContext(request);
    const data = request.data || {};
    const userId = String(data.userId || "").trim();
    const updates = data.updates || {};
    if (!userId) {
      throw new HttpsError("invalid-argument", "userId required");
    }

    const allowed = [
      "isAvailable",
      "isApproved",
      "name",
      "isActive",
      "email",
      "phone",
      "rating",
      "experienceYears",
      "city",
      "state",
      "address",
      "profileImage",
    ];
    const filtered = {
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };
    for (const key of allowed) {
      if (Object.prototype.hasOwnProperty.call(updates, key)) {
        filtered[key] = updates[key];
      }
    }

    if (Object.prototype.hasOwnProperty.call(filtered, "email") && filtered.email !== null) {
      filtered.email = validatedEmailUpdate(filtered.email);
    }
    if (Object.prototype.hasOwnProperty.call(filtered, "phone")) {
      filtered.phone = validatedPhoneUpdate(filtered.phone);
    }
    if (Object.prototype.hasOwnProperty.call(filtered, "rating")) {
      filtered.rating = validatedRatingUpdate(filtered.rating);
    }

    const db = getDb();
    const userRef = db.collection("users").doc(userId);
    let changedKeys = [];
    let previousEmail = null;

    await db.runTransaction(async (tx) => {
      const userSnap = await tx.get(userRef);
      if (!userSnap.exists) {
        throw new HttpsError("not-found", "User not found");
      }

      const before = userSnap.data() || {};
      previousEmail = typeof before.email === "string" ? before.email.trim().toLowerCase() : null;
      tx.update(userRef, filtered);

      const mergedAfter = {
        ...before,
        ...stripAuditInternalFields(filtered),
      };

      changedKeys = Object.keys(filtered).filter((key) => key !== "updatedAt");
      const auditRef = db.collection("admin_audit_logs").doc();
      tx.set(
        auditRef,
        createAuditRecord({
          request,
          adminContext,
          actionCategory: "USER_UPDATE",
          targetEntityId: userId,
          targetEntityType: "users",
          previousState: stripAuditInternalFields(before),
          newState: stripAuditInternalFields(mergedAfter),
        })
      );
    });

    // Keep Firebase Auth in step when the login email changes - previously
    // only the Firestore doc was updated, so sign-in email and profile email
    // drifted apart. Best-effort: the id may belong to a servicePersonnel
    // document that has no Auth account.
    if (filtered.email && filtered.email !== previousEmail) {
      try {
        await admin.auth().updateUser(userId, { email: filtered.email });
      } catch (_) {
        // ignore - not every users/{id} doc maps 1:1 to an Auth user
      }
    }

    if (changedKeys.length > 0) {
      await notifyUserChange(
        userId,
        "Profile Updated",
        `Admin updated your profile fields: ${changedKeys.join(", ")}`,
        "profile_updated"
      );
    }

    if (Object.prototype.hasOwnProperty.call(filtered, "isApproved")) {
      await notifyUserChange(
        userId,
        filtered.isApproved ? "Verification Approved" : "Verification Updated",
        filtered.isApproved
          ? "Your verification has been approved by admin."
          : "Your verification status has been updated by admin.",
        "verification_update"
      );
    }

    return { success: true };
  }
);

exports.adminUpsertUser = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    const adminContext = await getAdminContext(request);
    const userId = normalizeId(request.data?.userId);
    const payload = request.data?.data || {};

    if (!userId) {
      throw new HttpsError("invalid-argument", "userId required");
    }

    const allowed = [
      "name",
      "email",
      "phone",
      "role",
      "isActive",
      "isAvailable",
      "isApproved",
      "city",
      "state",
      "address",
      "rating",
      "experienceYears",
    ];

    const filtered = {
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    for (const key of allowed) {
      if (Object.prototype.hasOwnProperty.call(payload, key)) {
        filtered[key] = payload[key];
      }
    }

    if (Object.prototype.hasOwnProperty.call(filtered, "role")) {
      const role = String(filtered.role || "").trim().toLowerCase();
      // Admin grants flow exclusively through grantAdminRole - never through
      // this generic profile writer.
      if (!["family", "caregiver"].includes(role)) {
        throw new HttpsError("invalid-argument", "role must be 'family' or 'caregiver'");
      }
      filtered.role = role;
    }
    if (Object.prototype.hasOwnProperty.call(filtered, "email") &&
      filtered.email !== null && filtered.email !== "") {
      filtered.email = validatedEmailUpdate(filtered.email);
    }
    if (Object.prototype.hasOwnProperty.call(filtered, "phone")) {
      filtered.phone = validatedPhoneUpdate(filtered.phone);
    }
    if (Object.prototype.hasOwnProperty.call(filtered, "rating")) {
      filtered.rating = validatedRatingUpdate(filtered.rating);
    }

    const db = getDb();
    const userRef = db.collection("users").doc(userId);
    let wasCreated = false;
    await db.runTransaction(async (tx) => {
      const userSnap = await tx.get(userRef);
      const before = userSnap.exists ? (userSnap.data() || {}) : null;
      // Only stamp createdAt on genuine creation - previously the merge
      // payload always carried serverTimestamp(), rewriting the original
      // creation time on every admin edit.
      if (!userSnap.exists) {
        wasCreated = true;
        filtered.createdAt = admin.firestore.FieldValue.serverTimestamp();
      }
      tx.set(userRef, filtered, { merge: true });

      const after = {
        ...(before || {}),
        ...stripAuditInternalFields(filtered),
      };
      const auditRef = db.collection("admin_audit_logs").doc();
      tx.set(
        auditRef,
        createAuditRecord({
          request,
          adminContext,
          actionCategory: "USER_UPSERT",
          targetEntityId: userId,
          targetEntityType: "users",
          previousState: stripAuditInternalFields(before),
          newState: stripAuditInternalFields(after),
        })
      );
    });

    await notifyUserChange(
      userId,
      "Profile Updated",
      wasCreated
        ? "Your profile was created by admin."
        : "Your profile was updated by admin.",
      "profile_updated"
    );

    return { success: true };
  }
);

exports.adminDeleteUser = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    const adminContext = await assertPrimaryAdmin(request);
    const userId = String(request.data?.userId || "").trim();
    if (!userId) {
      throw new HttpsError("invalid-argument", "userId required");
    }

    const db = getDb();
    const activeStatuses = ["confirmed", "in_progress", "completion_requested"];
    const [asFamily, asCaregiver, asCaregiverLegacy] = await Promise.all([
      db
        .collection("bookings")
        .where("userId", "==", userId)
        .where("status", "in", activeStatuses)
        .limit(1)
        .get(),
      db
        .collection("bookings")
        .where("servicePersonnelId", "==", userId)
        .where("status", "in", activeStatuses)
        .limit(1)
        .get(),
      db
        .collection("bookings")
        .where("caregiverId", "==", userId)
        .where("status", "in", activeStatuses)
        .limit(1)
        .get(),
    ]);

    if (!asFamily.empty || !asCaregiver.empty || !asCaregiverLegacy.empty) {
      throw new HttpsError("failed-precondition", "User has active bookings");
    }

    const userRef = db.collection("users").doc(userId);
    await db.runTransaction(async (tx) => {
      const userSnap = await tx.get(userRef);
      const before = userSnap.exists ? (userSnap.data() || {}) : null;
      const anonymized = {
        name: "Deleted User",
        email: `deleted_${userId}@anon.local`,
        phone: null,
        fcmToken: null,
        isActive: false,
        deletedAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      };

      tx.set(userRef, anonymized, { merge: true });
      const auditRef = db.collection("admin_audit_logs").doc();
      tx.set(
        auditRef,
        createAuditRecord({
          request,
          adminContext,
          actionCategory: "USER_DELETE",
          targetEntityId: userId,
          targetEntityType: "users",
          previousState: redactUserPiiForAudit(stripAuditInternalFields(before)),
          newState: {
            ...redactUserPiiForAudit(stripAuditInternalFields(before)),
            name: "Deleted User",
            email: hashPiiForAudit(`deleted_${userId}@anon.local`),
            phone: null,
            isActive: false,
          },
        })
      );
    });

    try {
      await admin.auth().deleteUser(userId);
    } catch (_) {
    }

    return { success: true };
  }
);

async function enrichBookingsWithUserNames(db, bookings) {
  if (!Array.isArray(bookings) || bookings.length === 0) {
    return [];
  }
  const missingUserIds = [];
  for (const b of bookings) {
    const uid = normalizeId(b.userId || b.familyId);
    const hasName = typeof b.userName === "string" && b.userName.trim().length > 0;
    if (uid && !hasName) {
      missingUserIds.push(uid);
    }
  }

  const uniqueUserIds = [...new Set(missingUserIds)];
  const userMap = new Map();

  if (uniqueUserIds.length > 0) {
    const userRefs = uniqueUserIds.map((id) => db.collection("users").doc(id));
    const userSnaps = await db.getAll(...userRefs);
    for (const snap of userSnaps) {
      if (snap.exists) {
        userMap.set(snap.id, snap.data() || {});
      }
    }
  }

  return bookings.map((b) => {
    const uid = normalizeId(b.userId || b.familyId);
    const userData = userMap.get(uid) || {};
    const resolvedName = String(
      b.userName || userData.name || userData.fullName || userData.displayName || ""
    ).trim();
    const resolvedPhone = String(
      b.userPhone || b.phone || userData.phone || userData.phoneNumber || ""
    ).trim();
    const resolvedEmail = String(
      b.userEmail || b.email || userData.email || ""
    ).trim();

    const enriched = { ...b };
    if (resolvedName) {
      enriched.userName = resolvedName;
    }
    if (resolvedPhone) {
      enriched.userPhone = resolvedPhone;
    }
    if (resolvedEmail) {
      enriched.userEmail = resolvedEmail;
    }
    return enriched;
  });
}

exports.adminListBookings = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    await assertAdmin(request);
    const data = request.data || {};
    const bookingId = normalizeId(data.bookingId);
    const userId = normalizeId(data.userId);
    const servicePersonnelId = normalizeId(data.servicePersonnelId);
    const status = typeof data.status === "string" && data.status.trim() ? data.status.trim() : null;
    const search = typeof data.search === "string" ? data.search.trim().toLowerCase() : "";
    const limit = Math.max(1, Math.min(Number(data.limit || 20), 100));
    const startAfterId = typeof data.startAfter === "string" ? data.startAfter : null;

    const db = getDb();

    if (bookingId) {
      const bookingSnap = await db.collection("bookings").doc(bookingId).get();
      if (!bookingSnap.exists) {
        return { bookings: [], lastId: null, hasMore: false };
      }
      const booking = { ...(bookingSnap.data() || {}), id: bookingSnap.id };
      if (status && String(booking.status || "") !== status) {
        return { bookings: [], lastId: null, hasMore: false };
      }
      if (userId && String(booking.userId || "") !== userId) {
        return { bookings: [], lastId: null, hasMore: false };
      }
      const assignedId = String(booking.servicePersonnelId || booking.caregiverId || "");
      if (servicePersonnelId && assignedId !== servicePersonnelId) {
        return { bookings: [], lastId: null, hasMore: false };
      }
      const enrichedBookings = await enrichBookingsWithUserNames(db, [booking]);
      return {
        bookings: enrichedBookings,
        lastId: null,
        hasMore: false,
      };
    }

    if (search) {
      const SEARCH_SCAN_LIMIT = 500;
      let snap;
      try {
        snap = await db
          .collection("bookings")
          .orderBy("createdAt", "desc")
          .limit(SEARCH_SCAN_LIMIT)
          .get();
      } catch (e) {
        snap = await db.collection("bookings").limit(SEARCH_SCAN_LIMIT).get();
      }

      let rawBookings = snap.docs.map((doc) => ({ ...doc.data(), id: doc.id }));
      rawBookings = await enrichBookingsWithUserNames(db, rawBookings);

      const searchHits = [];
      for (const booking of rawBookings) {
        if (status && String(booking.status || "") !== status) {
          continue;
        }
        if (userId && String(booking.userId || "") !== userId) {
          continue;
        }
        const assignedId = String(booking.servicePersonnelId || booking.caregiverId || "");
        if (servicePersonnelId && assignedId !== servicePersonnelId) {
          continue;
        }

        const idMatch =
          String(booking.id || "").toLowerCase().includes(search) ||
          String(booking.displayId || "").toLowerCase().includes(search) ||
          String(booking.supportCode || "").toLowerCase().includes(search) ||
          String(booking.transactionId || "").toLowerCase().includes(search) ||
          String(booking.paymentId || "").toLowerCase().includes(search);
        const nameMatch = String(booking.userName || "").toLowerCase().includes(search);
        const elderMatch = String(booking.elderName || "").toLowerCase().includes(search);
        const phoneMatch =
          String(booking.userPhone || booking.phone || "").toLowerCase().includes(search);
        const emailMatch =
          String(booking.userEmail || booking.email || "").toLowerCase().includes(search);
        const serviceMatch =
          String(booking.serviceName || booking.serviceTitle || booking.service || "")
            .toLowerCase()
            .includes(search);
        const caregiverMatch =
          String(booking.servicePersonnelName || booking.caregiverName || "")
            .toLowerCase()
            .includes(search);

        if (
          idMatch ||
          nameMatch ||
          elderMatch ||
          phoneMatch ||
          emailMatch ||
          serviceMatch ||
          caregiverMatch
        ) {
          searchHits.push(booking);
        }

        if (searchHits.length >= limit) {
          break;
        }
      }

      searchHits.sort(sortByTimelineDesc);

      return {
        bookings: searchHits,
        lastId: null,
        hasMore: false,
      };
    }

    let query = db.collection("bookings").orderBy("createdAt", "desc").limit(limit);
    if (userId || servicePersonnelId || status) {
      query = db.collection("bookings");
      if (userId) {
        query = query.where("userId", "==", userId);
      }
      if (servicePersonnelId) {
        query = query.where("servicePersonnelId", "==", servicePersonnelId);
      }
      if (status) {
        query = query.where("status", "==", status);
      }
      query = query.orderBy("createdAt", "desc").limit(limit);
    }

    if (startAfterId) {
      const cursor = await db.collection("bookings").doc(startAfterId).get();
      if (cursor.exists) {
        query = query.startAfter(cursor);
      }
    }

    const snap = await query.get();
    let bookings = snap.docs.map((doc) => ({ ...doc.data(), id: doc.id }));
    bookings = await enrichBookingsWithUserNames(db, bookings);

    return {
      bookings,
      lastId: snap.docs.length === limit ? snap.docs[snap.docs.length - 1].id : null,
      hasMore: snap.docs.length === limit,
    };
  }
);

exports.adminUpdateBooking = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    const adminContext = await getAdminContext(request);
    const adminEmail = adminContext.email;
    const data = request.data || {};
    const bookingId = normalizeId(data.bookingId);
    const updates = data.updates || {};

    if (!bookingId) {
      throw new HttpsError("invalid-argument", "bookingId required");
    }

    const allowed = [
      "status",
      "servicePersonnelId",
      "caregiverId",
      "servicePersonnelName",
      "caregiverName",
      "price",
      "totalAmount",
      "adminNote",
      "notes",
      "date",
      "startTime",
      "endTime",
    ];

    const allowedStatuses = [
      "pending_payment",
      "confirmed",
      "in_progress",
      "completion_requested",
    ];
    // Terminal statuses are deliberately NOT editable here: setting
    // "cancelled"/"completed"/"expired" directly bypasses the refund pipeline
    // (processBookingCancellationWithRefund) and earnings release/reversal,
    // silently losing caregiver payouts or customer refunds. Route those
    // transitions through the dedicated flows instead.
    const terminalStatuses = ["completed", "cancelled", "expired"];

    const db = getDb();
    const bookingRef = db.collection("bookings").doc(bookingId);
    const bookingSnap = await bookingRef.get();
    if (!bookingSnap.exists) {
      throw new HttpsError("not-found", "Booking not found");
    }

    const booking = bookingSnap.data() || {};
    if (terminalStatuses.includes(String(booking.status))) {
      throw new HttpsError(
        "failed-precondition",
        `Booking is already ${booking.status} and can no longer be edited`
      );
    }

    const filtered = {
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      adminMutatedBy: adminEmail,
      adminMutatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    for (const key of allowed) {
      if (Object.prototype.hasOwnProperty.call(updates, key)) {
        filtered[key] = updates[key];
      }
    }

    if (Object.prototype.hasOwnProperty.call(filtered, "status")) {
      const requestedStatus = String(filtered.status);
      if (terminalStatuses.includes(requestedStatus)) {
        throw new HttpsError(
          "failed-precondition",
          requestedStatus === "cancelled"
            ? "Use adminCancelBooking so refunds and earnings are processed"
            : `"${requestedStatus}" is a terminal status managed by the system`
        );
      }
      if (!allowedStatuses.includes(requestedStatus)) {
        throw new HttpsError("invalid-argument", "Invalid booking status");
      }
    }

    const previousCaregiverId = String(
      booking.servicePersonnelId || booking.caregiverId || ""
    );
    const requestedCaregiverId = normalizeId(filtered.servicePersonnelId || filtered.caregiverId);

    if (requestedCaregiverId) {
      const [caregiverUserDoc, caregiverPersonnelDoc] = await Promise.all([
        db.collection("users").doc(requestedCaregiverId).get(),
        db.collection("servicePersonnel").doc(requestedCaregiverId).get(),
      ]);

      if (!caregiverUserDoc.exists && !caregiverPersonnelDoc.exists) {
        throw new HttpsError("not-found", "Assigned caregiver not found");
      }

      const caregiverData = caregiverPersonnelDoc.data() || caregiverUserDoc.data() || {};
      const resolvedName = String(caregiverData.name || "").trim();

      filtered.servicePersonnelId = requestedCaregiverId;
      filtered.caregiverId = requestedCaregiverId;
      filtered.servicePersonnelName = resolvedName || filtered.servicePersonnelName || "";
      filtered.caregiverName = resolvedName || filtered.caregiverName || "";
    }

    await db.runTransaction(async (tx) => {
      const currentSnap = await tx.get(bookingRef);
      const before = currentSnap.exists ? (currentSnap.data() || {}) : {};
      tx.update(bookingRef, filtered);

      const after = {
        ...before,
        ...stripAuditInternalFields(filtered),
      };

      const auditRef = db.collection("admin_audit_logs").doc();
      tx.set(
        auditRef,
        createAuditRecord({
          request,
          adminContext,
          actionCategory: "BOOKING_UPDATE",
          targetEntityId: bookingId,
          targetEntityType: "bookings",
          previousState: stripAuditInternalFields(before),
          newState: stripAuditInternalFields(after),
        })
      );
    });

    const changedFields = Object.keys(filtered).filter(
      (key) => !["updatedAt", "adminMutatedBy", "adminMutatedAt"].includes(key)
    );

    if (booking.userId) {
      await sendPushNotification(
        booking.userId,
        "Booking Updated",
        `Admin updated your booking (${changedFields.join(", ") || "details"}).`,
        "booking_updated",
        bookingId
      );
    }

    const nextCaregiverId = requestedCaregiverId || previousCaregiverId;
    if (nextCaregiverId) {
      await sendPushNotification(
        nextCaregiverId,
        "Booking Updated",
        "An admin updated a booking assigned to you.",
        "booking_updated",
        bookingId
      );
    }

    if (
      requestedCaregiverId &&
      previousCaregiverId &&
      requestedCaregiverId !== previousCaregiverId
    ) {
      await sendPushNotification(
        previousCaregiverId,
        "Booking Reassigned",
        "A booking has been reassigned to another caregiver by admin.",
        "booking_reassigned",
        bookingId
      );
    }

    return { success: true };
  }
);

exports.adminReassignCaregiver = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    const adminContext = await getAdminContext(request);
    const adminEmail = adminContext.email;
    const data = request.data || {};
    const bookingId = String(data.bookingId || "").trim();
    const newCaregiverId = String(data.newCaregiverId || "").trim();
    const reason = String(data.reason || "").trim();

    if (!bookingId || !newCaregiverId) {
      throw new HttpsError("invalid-argument", "bookingId and newCaregiverId required");
    }

    const db = getDb();
    const [bookingSnap, caregiverUserSnap, caregiverPersonnelSnap] = await Promise.all([
      db.collection("bookings").doc(bookingId).get(),
      db.collection("users").doc(newCaregiverId).get(),
      db.collection("servicePersonnel").doc(newCaregiverId).get(),
    ]);

    if (!bookingSnap.exists) {
      throw new HttpsError("not-found", "Booking not found");
    }
    if (!caregiverUserSnap.exists && !caregiverPersonnelSnap.exists) {
      throw new HttpsError("not-found", "Caregiver not found");
    }

    const booking = bookingSnap.data() || {};
    const caregiver = caregiverPersonnelSnap.data() || caregiverUserSnap.data() || {};
    const caregiverName = String(caregiver.name || "").trim();

    const bookingRef = db.collection("bookings").doc(bookingId);
    await db.runTransaction(async (tx) => {
      const currentSnap = await tx.get(bookingRef);
      const before = currentSnap.exists ? (currentSnap.data() || {}) : {};
      const mutation = {
        servicePersonnelId: newCaregiverId,
        caregiverId: newCaregiverId,
        servicePersonnelName: caregiverName,
        caregiverName: caregiverName,
        adminReassigned: true,
        adminReassignReason: reason,
        adminMutatedBy: adminEmail,
        adminMutatedAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      };
      tx.update(bookingRef, mutation);

      const after = {
        ...before,
        ...stripAuditInternalFields(mutation),
      };

      const auditRef = db.collection("admin_audit_logs").doc();
      tx.set(
        auditRef,
        createAuditRecord({
          request,
          adminContext,
          actionCategory: "BOOKING_REASSIGN",
          targetEntityId: bookingId,
          targetEntityType: "bookings",
          previousState: stripAuditInternalFields(before),
          newState: stripAuditInternalFields(after),
        })
      );
    });

    await Promise.all([
      booking.userId
        ? sendPushNotification(
          booking.userId,
          "Caregiver Updated",
          "Your caregiver has been updated.",
          "caregiver_changed",
          bookingId
        )
        : Promise.resolve(),
      sendPushNotification(
        newCaregiverId,
        "New Booking",
        "You have been assigned a booking.",
        "booking_assigned",
        bookingId
      ),
    ]);

    return { success: true };
  }
);

exports.adminCancelBooking = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    const adminContext = await getAdminContext(request);
    const adminEmail = adminContext.email;
    const data = request.data || {};
    const bookingId = String(data.bookingId || "").trim();
    const reason = String(data.reason || "").trim();
    const issueRefund = data.issueRefund !== false;

    if (!bookingId) {
      throw new HttpsError("invalid-argument", "bookingId required");
    }
    if (!issueRefund) {
      throw new HttpsError(
        "failed-precondition",
        "Admin cancellation requires issueRefund=true."
      );
    }

    const db = getDb();
    const bookingRef = db.collection("bookings").doc(bookingId);
    const bookingSnap = await bookingRef.get();
    if (!bookingSnap.exists) {
      throw new HttpsError("not-found", "Booking not found");
    }

    const booking = bookingSnap.data() || {};
    if (["completed", "cancelled", "expired"].includes(booking.status)) {
      throw new HttpsError("failed-precondition", "Cannot cancel this booking");
    }

    const before = booking;

    const cancelResult = await processBookingCancellationWithRefund({
      request,
      bookingId,
      actorUid: request.auth.uid,
      isAdmin: true,
      cancelledBy: "admin",
      refundReason: reason || "admin_cancellation",
      familyCancellationMessage: "Your booking was cancelled by admin.",
      caregiverCancellationMessage: "An assigned booking has been cancelled by admin.",
    });

    await bookingRef.set(
      {
        cancellationReason: reason || "admin_cancellation",
        adminMutatedBy: adminEmail,
        adminMutatedAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    const updatedSnap = await bookingRef.get();
    const after = updatedSnap.exists ? (updatedSnap.data() || {}) : before;

    await db.collection("admin_audit_logs").doc().set(
      createAuditRecord({
        request,
        adminContext,
        actionCategory: "BOOKING_CANCEL",
        targetEntityId: bookingId,
        targetEntityType: "bookings",
        previousState: stripAuditInternalFields(before),
        newState: stripAuditInternalFields(after),
      })
    );

    return {
      ...cancelResult,
      issueRefund,
    };
  }
);

exports.adminGetPricing = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    await assertAdmin(request);

    const normalizeServiceForAdmin = (id, service) => {
      const value = service || {};
      const options = Array.isArray(value.options) ? value.options : [];
      const primaryOption = options.find((item) => item && typeof item === "object") || null;

      const resolvedName = String(
        value.name || value.title || value.serviceName || ""
      ).trim() || `Service ${id}`;

      const resolvedPrice =
        toFiniteNumber(value.price) ??
        toFiniteNumber(value.amount) ??
        toFiniteNumber(primaryOption?.price) ??
        0;

      const resolvedDurationHours =
        parseDurationHours(value.durationHours) ??
        parseDurationHours(value.duration) ??
        parseDurationHours(primaryOption?.durationHours) ??
        parseDurationHours(primaryOption?.duration) ??
        0;

      const numericIdOrder = toFiniteNumber(id);
      const resolvedOrder =
        toFiniteNumber(value.order) ??
        (numericIdOrder !== null && numericIdOrder >= 0 ? numericIdOrder : 999);
      const resolvedIsActive = typeof value.isActive === "boolean"
        ? value.isActive
        : (typeof value.isPopular === "boolean" ? value.isPopular : true);

      const resolvedMaxQuantity =
        toFiniteNumber(value.maxQuantity) ??
        toFiniteNumber(primaryOption?.maxQuantity);

      return {
        ...value,
        id,
        name: resolvedName,
        serviceName: resolvedName,
        title: String(value.title || resolvedName),
        category: String(value.category || value.type || "-").trim() || "-",
        description: String(value.description || ""),
        price: resolvedPrice,
        durationHours: resolvedDurationHours,
        order: Number.isFinite(resolvedOrder) ? resolvedOrder : 999,
        isActive: resolvedIsActive,
        maxQuantity: resolvedMaxQuantity ?? null,
      };
    };

    const snap = await getDb().collection("services").get();
    const services = snap.docs
      .map((doc) => normalizeServiceForAdmin(doc.id, doc.data() || {}))
      .sort((left, right) => Number(left.order || 999) - Number(right.order || 999));
    return {
      services,
    };
  }
);

exports.adminUpdatePricing = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    const adminContext = await getAdminContext(request);
    const data = request.data || {};
    const serviceId = String(data.serviceId || "").trim();
    const updates = data.updates || {};

    if (!serviceId) {
      throw new HttpsError("invalid-argument", "serviceId required");
    }

    const allowed = [
      "price",
      "name",
      "title",
      "isActive",
      "isPopular",
      "durationHours",
      "category",
      "description",
      "order",
      "maxQuantity",
      "options",
      "includedItems",
      "imageUrl",
    ];
    const filtered = {
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };
    for (const key of allowed) {
      if (Object.prototype.hasOwnProperty.call(updates, key)) {
        filtered[key] = updates[key];
      }
    }

    if (Object.prototype.hasOwnProperty.call(filtered, "isActive") &&
      !Object.prototype.hasOwnProperty.call(filtered, "isPopular")) {
      filtered.isPopular = filtered.isActive;
    }
    if (Object.prototype.hasOwnProperty.call(filtered, "isPopular") &&
      !Object.prototype.hasOwnProperty.call(filtered, "isActive")) {
      filtered.isActive = filtered.isPopular;
    }

    // Pricing feeds checkout directly - reject junk before it reaches the store.
    if (Object.prototype.hasOwnProperty.call(filtered, "price")) {
      const price = Number(filtered.price);
      if (!Number.isFinite(price) || price < 0) {
        throw new HttpsError("invalid-argument", "price must be a non-negative number");
      }
      filtered.price = price;
    }
    if (Object.prototype.hasOwnProperty.call(filtered, "durationHours")) {
      const hours = parseDurationHours(filtered.durationHours);
      if (hours === null) {
        throw new HttpsError("invalid-argument", "durationHours must be a positive number");
      }
      filtered.durationHours = hours;
    }
    if (Object.prototype.hasOwnProperty.call(filtered, "maxQuantity") &&
      filtered.maxQuantity !== null) {
      const maxQuantity = Number(filtered.maxQuantity);
      if (!Number.isFinite(maxQuantity) || maxQuantity < 0) {
        throw new HttpsError("invalid-argument", "maxQuantity must be a non-negative number");
      }
      filtered.maxQuantity = Math.floor(maxQuantity);
    }
    if (Object.prototype.hasOwnProperty.call(filtered, "options") &&
      !Array.isArray(filtered.options)) {
      throw new HttpsError("invalid-argument", "options must be an array");
    }

    const db = getDb();
    const serviceRef = db.collection("services").doc(serviceId);
    await db.runTransaction(async (tx) => {
      const serviceSnap = await tx.get(serviceRef);
      if (!serviceSnap.exists) {
        throw new HttpsError("not-found", "Service not found");
      }

      const before = serviceSnap.data() || {};
      tx.update(serviceRef, filtered);
      const after = {
        ...before,
        ...stripAuditInternalFields(filtered),
      };
      const auditRef = db.collection("admin_audit_logs").doc();
      tx.set(
        auditRef,
        createAuditRecord({
          request,
          adminContext,
          actionCategory: "SERVICE_UPDATE",
          targetEntityId: serviceId,
          targetEntityType: "services",
          previousState: stripAuditInternalFields(before),
          newState: stripAuditInternalFields(after),
        })
      );
    });
    return { success: true };
  }
);

exports.adminCreateService = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    const adminContext = await getAdminContext(request);
    const service = request.data?.service || {};
    const name = String(service.name || "").trim();
    const options = Array.isArray(service.options)
      ? service.options.filter((item) => item && typeof item === "object")
      : [];

    const normalizedOptions = [];
    for (const option of options) {
      const optionPrice = toFiniteNumber(option.price);
      const optionDurationHours =
        parseDurationHours(option.durationHours) ??
        parseDurationHours(option.duration);
      if (optionPrice === null || optionPrice <= 0) {
        continue;
      }
      if (optionDurationHours === null || optionDurationHours <= 0) {
        continue;
      }

      const durationText = String(
        option.duration || `${optionDurationHours} hours`
      ).trim();

      normalizedOptions.push({
        ...option,
        duration: durationText,
        durationHours: optionDurationHours,
        price: optionPrice,
      });
    }

    const explicitPrice = toFiniteNumber(service.price);
    const explicitDurationHours = parseDurationHours(service.durationHours);
    const optionPrices = normalizedOptions.map((item) => Number(item.price));
    const optionDurations = normalizedOptions.map((item) => Number(item.durationHours));

    const priceCandidates = [];
    if (explicitPrice !== null && explicitPrice > 0) {
      priceCandidates.push(explicitPrice);
    }
    priceCandidates.push(...optionPrices.filter((value) => Number.isFinite(value) && value > 0));

    const durationCandidates = [];
    if (explicitDurationHours !== null && explicitDurationHours > 0) {
      durationCandidates.push(explicitDurationHours);
    }
    durationCandidates.push(
      ...optionDurations.filter((value) => Number.isFinite(value) && value > 0)
    );

    const price = priceCandidates.length > 0 ? Math.min(...priceCandidates) : NaN;
    const durationHours = durationCandidates.length > 0 ? Math.min(...durationCandidates) : 1;

    if (!name || !Number.isFinite(price) || price <= 0) {
      throw new HttpsError(
        "invalid-argument",
        "Service name and positive price are required"
      );
    }

    const db = getDb();
    const docRef = db.collection("services").doc();
    const payload = {
      id: docRef.id,
      name,
      price,
      durationHours: Number.isFinite(durationHours) && durationHours > 0
        ? durationHours
        : 1,
      isActive: service.isActive !== false,
      isPopular: service.isPopular === true || service.isActive !== false,
      category: String(service.category || "general"),
      description: String(service.description || ""),
      order: Number(service.order || 999),
      maxQuantity: toFiniteNumber(service.maxQuantity),
      options: normalizedOptions.length > 0 ? normalizedOptions : [
        {
          duration: `${durationHours} hours`,
          durationHours,
          price,
        },
      ],
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    const batch = db.batch();
    batch.set(docRef, payload);
    const auditRef = db.collection("admin_audit_logs").doc();
    batch.set(
      auditRef,
      createAuditRecord({
        request,
        adminContext,
        actionCategory: "SERVICE_CREATE",
        targetEntityId: docRef.id,
        targetEntityType: "services",
        previousState: null,
        newState: stripAuditInternalFields({ ...payload }),
      })
    );
    await batch.commit();

    return { success: true, serviceId: docRef.id };
  }
);

exports.adminDeleteService = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    const adminContext = await getAdminContext(request);
    const serviceId = normalizeId(request.data?.serviceId);
    if (!serviceId) {
      throw new HttpsError("invalid-argument", "serviceId required");
    }
    const db = getDb();
    const serviceRef = db.collection("services").doc(serviceId);
    await db.runTransaction(async (tx) => {
      const serviceSnap = await tx.get(serviceRef);
      if (!serviceSnap.exists) {
        throw new HttpsError("not-found", "Service not found");
      }

      const before = serviceSnap.data() || {};
      tx.delete(serviceRef);
      const auditRef = db.collection("admin_audit_logs").doc();
      tx.set(
        auditRef,
        createAuditRecord({
          request,
          adminContext,
          actionCategory: "SERVICE_DELETE",
          targetEntityId: serviceId,
          targetEntityType: "services",
          previousState: stripAuditInternalFields(before),
          newState: null,
        })
      );
    });
    return { success: true };
  }
);

exports.adminUpdatePlatformFee = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    const adminContext = await getAdminContext(request);
    const feePercent = Number(request.data?.feePercent);
    if (!Number.isFinite(feePercent) || feePercent < 0 || feePercent > 50) {
      throw new HttpsError("invalid-argument", "Fee must be a number between 0 and 50");
    }

    const db = getDb();
    const pricingRef = db.collection("config").doc("pricing");
    await db.runTransaction(async (tx) => {
      const pricingSnap = await tx.get(pricingRef);
      const before = pricingSnap.exists ? (pricingSnap.data() || {}) : null;
      const mutation = {
        platformFeePercent: feePercent,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      };
      tx.set(pricingRef, mutation, { merge: true });
      const after = {
        ...(before || {}),
        platformFeePercent: feePercent,
      };
      const auditRef = db.collection("admin_audit_logs").doc();
      tx.set(
        auditRef,
        createAuditRecord({
          request,
          adminContext,
          actionCategory: "CONFIG_UPDATE",
          targetEntityId: "pricing",
          targetEntityType: "config",
          previousState: stripAuditInternalFields(before),
          newState: stripAuditInternalFields(after),
        })
      );
    });
    return { success: true };
  }
);

exports.adminUploadEntityImage = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    const adminContext = await getAdminContext(request);

    const entityType = sanitizeEntityType(request.data?.entityType);
    const entityId = normalizeId(request.data?.entityId);
    const contentType = String(request.data?.contentType || "").trim().toLowerCase();
    const dataBase64 = String(request.data?.dataBase64 || "").trim();
    const fileNameHint = normalizeId(request.data?.fileName);

    if (!entityId || !dataBase64) {
      throw new HttpsError(
        "invalid-argument",
        "entityId and dataBase64 are required"
      );
    }
    const allowedImageTypes = [
      "image/png",
      "image/webp",
      "image/gif",
      "image/jpeg",
      "image/jpg",
    ];
    if (!allowedImageTypes.includes(contentType)) {
      throw new HttpsError("invalid-argument", "Only allowed image types (PNG, WEBP, GIF, JPEG) are supported");
    }

    let collection = "";
    let imageField = "";
    let storagePrefix = "";
    if (entityType === "caregiver") {
      collection = "users";
      imageField = "profileImage";
      storagePrefix = "caregivers";
    } else if (entityType === "service_personnel") {
      collection = "servicePersonnel";
      imageField = "profileImage";
      storagePrefix = "personnel";
    } else if (entityType === "service") {
      collection = "services";
      imageField = "imageUrl";
      storagePrefix = "services";
    } else {
      throw new HttpsError("invalid-argument", "Unsupported entityType");
    }

    const bytes = Buffer.from(dataBase64, "base64");
    // 8MB binary inflates to ~10.7MB base64, which exceeds the ~10MiB
    // transport cap of callable requests - uploads near the old ceiling died
    // with a confusing transport error. 6MB keeps the encoded payload safe.
    if (!bytes.length || bytes.length > 6 * 1024 * 1024) {
      throw new HttpsError(
        "invalid-argument",
        "Image size must be between 1 byte and 6 MB"
      );
    }

    const detectedType = detectImageMimeType(bytes);
    if (!detectedType) {
      throw new HttpsError(
        "invalid-argument",
        "File content does not match a supported image format (PNG, WEBP, GIF, JPEG)"
      );
    }
    const declaredFamily = contentType === "image/jpg" ? "image/jpeg" : contentType;
    if (detectedType !== declaredFamily) {
      throw new HttpsError(
        "invalid-argument",
        `Declared type ${contentType} does not match actual file content (${detectedType})`
      );
    }
    const resolvedContentType = detectedType;

    const targetRef = getDb().collection(collection).doc(entityId);
    const targetSnap = await targetRef.get();
    if (!targetSnap.exists) {
      throw new HttpsError("not-found", "Target document not found");
    }

    const previousImageUrl =
      typeof (targetSnap.data() || {})[imageField] === "string"
        ? targetSnap.data()[imageField]
        : null;

    const extension = safeImageExtension(resolvedContentType);
    const sanitizedHint = fileNameHint
      ? fileNameHint.replace(/[^a-zA-Z0-9._-]/g, "_")
      : "upload";
    const path = `admin_uploads/${storagePrefix}/${entityId}/${Date.now()}_${sanitizedHint}.${extension}`;

    const bucket = admin.storage().bucket();
    const downloadToken = crypto.randomUUID();
    const file = bucket.file(path);
    await file.save(bytes, {
      metadata: {
        contentType: resolvedContentType,
        cacheControl: "public,max-age=3600",
        metadata: {
          firebaseStorageDownloadTokens: downloadToken,
        },
      },
      resumable: false,
    });

    const bucketName = bucket.name || "golden-care-d4863.firebasestorage.app";
    const downloadUrl = `https://firebasestorage.googleapis.com/v0/b/${bucketName}/o/${encodeURIComponent(path)}?alt=media&token=${downloadToken}`;

    const db = getDb();
    await db.runTransaction(async (tx) => {
      const targetCurrentSnap = await tx.get(targetRef);
      const before = targetCurrentSnap.exists ? (targetCurrentSnap.data() || {}) : {};
      tx.set(
        targetRef,
        {
          [imageField]: downloadUrl,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      const after = {
        ...before,
        [imageField]: downloadUrl,
      };

      const auditRef = db.collection("admin_audit_logs").doc();
      tx.set(
        auditRef,
        createAuditRecord({
          request,
          adminContext,
          actionCategory: "MEDIA_UPDATE",
          targetEntityId: entityId,
          targetEntityType: collection,
          previousState: stripAuditInternalFields(before),
          newState: stripAuditInternalFields(after),
        })
      );
    });

    // Best-effort cleanup of the replaced upload so public-read storage does
    // not accumulate an orphaned copy on every image change.
    if (previousImageUrl && previousImageUrl.includes("/o/admin_uploads/")) {
      try {
        const previousPath = decodeURIComponent(
          previousImageUrl.split("/o/")[1].split("?")[0]
        );
        await bucket.file(previousPath).delete({ ignoreNotFound: true });
      } catch (_) {
        // non-fatal - old token URLs expire independently
      }
    }

    return {
      success: true,
      path,
      downloadUrl,
      field: imageField,
    };
  }
);

exports.adminListTransactions = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    await assertAdmin(request);
    const data = request.data || {};
    const transactionId = normalizeId(data.transactionId);
    const bookingId = normalizeId(data.bookingId);
    const userId = normalizeId(data.userId);
    const servicePersonnelId = normalizeId(data.servicePersonnelId);
    const limit = Math.max(1, Math.min(Number(data.limit || 20), 100));
    const startAfterId = typeof data.startAfter === "string" ? data.startAfter : null;

    const db = getDb();

    if (transactionId) {
      const txSnap = await db.collection("transactions").doc(transactionId).get();
      if (!txSnap.exists) {
        return { transactions: [], lastId: null, hasMore: false };
      }
      const txRaw = txSnap.data() || {};
      const bookingIdForTx = getTransactionBookingId(txRaw);
      let booking = null;
      if (bookingIdForTx) {
        const bookingSnap = await db.collection("bookings").doc(bookingIdForTx).get();
        booking = bookingSnap.exists ? bookingSnap.data() : null;
      }
      const tx = normalizeTransactionForAdmin(txSnap.id, txRaw, booking);
      const txBookingId = normalizeId(tx.bookingId || tx.referenceId);
      const txUserId = normalizeId(tx.userId);
      const txPersonnelId = normalizeId(tx.servicePersonnelId);
      if (bookingId && txBookingId !== bookingId) {
        return { transactions: [], lastId: null, hasMore: false };
      }
      if (userId && txUserId !== userId) {
        return { transactions: [], lastId: null, hasMore: false };
      }
      if (servicePersonnelId && txPersonnelId !== servicePersonnelId) {
        return { transactions: [], lastId: null, hasMore: false };
      }
      return {
        transactions: [tx],
        lastId: null,
        hasMore: false,
      };
    }

    let query = db
      .collection("transactions")
      .orderBy("createdAt", "desc")
      .limit(limit);
    if (userId || servicePersonnelId) {
      query = db.collection("transactions");
      if (userId) {
        query = query.where("userId", "==", userId);
      }
      if (servicePersonnelId) {
        query = query.where("servicePersonnelId", "==", servicePersonnelId);
      }
      query = query.orderBy("createdAt", "desc").limit(limit);
    }
    if (startAfterId) {
      const cursor = await db.collection("transactions").doc(startAfterId).get();
      if (cursor.exists) {
        query = query.startAfter(cursor);
      }
    }

    const snap = await query.get();
    let rawTransactions = snap.docs
      .map((doc) => ({ id: doc.id, ...(doc.data() || {}) }));

    if (bookingId) {
      rawTransactions = rawTransactions.filter((tx) => {
        const txBookingId = normalizeId(tx.bookingId || tx.referenceId);
        return txBookingId === bookingId;
      });
    }

    if (userId) {
      rawTransactions = rawTransactions.filter(
        (tx) => normalizeId(tx.userId || tx.familyId) === userId
      );
    }

    if (servicePersonnelId) {
      rawTransactions = rawTransactions.filter(
        (tx) =>
          normalizeId(tx.servicePersonnelId || tx.caregiverId || tx.partnerId) ===
          servicePersonnelId
      );
    }

    const bookingMap = await buildBookingMapForTransactions(db, rawTransactions);

    return {
      transactions: rawTransactions
        .map((tx) => {
          const bookingIdForTx = getTransactionBookingId(tx);
          const booking = bookingIdForTx ? (bookingMap.get(bookingIdForTx) || null) : null;
          return normalizeTransactionForAdmin(tx.id, tx, booking);
        }),
      lastId: snap.docs.length === limit ? snap.docs[snap.docs.length - 1].id : null,
      hasMore: snap.docs.length === limit,
    };
  }
);

exports.adminUpdateTransaction = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    await assertAdmin(request);
    throw new HttpsError(
      "permission-denied",
      "Transactions are immutable from the admin panel"
    );
  }
);

exports.adminListEarnings = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    await assertAdmin(request);
    const data = request.data || {};
    const caregiverId = normalizeId(data.caregiverId);
    const bookingId = normalizeId(data.bookingId);
    const status = normalizeId(data.status);
    const financialYear =
      typeof data.financialYear === "string" && data.financialYear.trim()
        ? data.financialYear.trim()
        : null;
    const limit = Math.max(1, Math.min(Number(data.limit || 50), 200));
    const startAfterId =
      typeof data.startAfter === "string" && data.startAfter.trim()
        ? data.startAfter.trim()
        : null;

    const db = getDb();
    let query = db.collection("earnings");

    if (caregiverId) {
      query = query.where("caregiverId", "==", caregiverId);
    }
    if (bookingId) {
      query = query.where("bookingId", "==", bookingId);
    }
    if (status) {
      query = query.where("status", "==", status);
    }
    if (financialYear) {
      query = query.where("financialYear", "==", financialYear);
    }

    query = query.orderBy("createdAt", "desc").limit(limit);

    if (startAfterId) {
      const cursor = await db.collection("earnings").doc(startAfterId).get();
      if (cursor.exists) {
        query = query.startAfter(cursor);
      }
    }

    const snap = await query.get();
    const earnings = snap.docs.map((doc) =>
      normalizeEarningForAdmin(doc.id, doc.data())
    );

    return {
      earnings,
      lastId: snap.docs.length === limit ? snap.docs[snap.docs.length - 1].id : null,
      hasMore: snap.docs.length === limit,
    };
  }
);

exports.adminListPayouts = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    await assertAdmin(request);
    const data = request.data || {};
    const caregiverId = normalizeId(data.caregiverId);
    const status = normalizeId(data.status);
    const limit = Math.max(1, Math.min(Number(data.limit || 50), 200));
    const startAfterId =
      typeof data.startAfter === "string" && data.startAfter.trim()
        ? data.startAfter.trim()
        : null;

    const db = getDb();
    let query = db.collection("payoutRequests");

    if (caregiverId) {
      query = query.where("caregiverId", "==", caregiverId);
    }
    if (status) {
      query = query.where("status", "==", status);
    }

    query = query.orderBy("createdAt", "desc").limit(limit);

    if (startAfterId) {
      const cursor = await db.collection("payoutRequests").doc(startAfterId).get();
      if (cursor.exists) {
        query = query.startAfter(cursor);
      }
    }

    const snap = await query.get();
    const payouts = snap.docs.map((doc) =>
      normalizePayoutForAdmin(doc.id, doc.data())
    );

    return {
      payouts,
      lastId: snap.docs.length === limit ? snap.docs[snap.docs.length - 1].id : null,
      hasMore: snap.docs.length === limit,
    };
  }
);

exports.adminEarningsReport = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    await assertAdmin(request);
    const data = request.data || {};
    const caregiverId = normalizeId(data.caregiverId);
    const financialYear =
      typeof data.financialYear === "string" && data.financialYear.trim()
        ? data.financialYear.trim()
        : null;

    const db = getDb();
    let query = db.collection("earnings");

    if (financialYear) {
      query = query.where("financialYear", "==", financialYear);
    }
    if (caregiverId) {
      query = query.where("caregiverId", "==", caregiverId);
    }

    // Projection: totals only need the money/status/grouping fields, not the
    // full earning documents (notes, metadata, etc.).
    const snap = await query.select(
      "status",
      "grossPaise",
      "feePaise",
      "tdsPaise",
      "netPaise",
      "caregiverId",
      "financialYear"
    ).get();

    const totals = {
      grossPaise: 0,
      feePaise: 0,
      tdsPaise: 0,
      netPaise: 0,
      count: 0,
    };
    const standardStatuses = [
      "held",
      "available",
      "reserved",
      "paid",
      "reversed",
    ];
    const byStatus = {};
    for (const s of standardStatuses) {
      byStatus[s] = {
        count: 0,
        grossPaise: 0,
        feePaise: 0,
        tdsPaise: 0,
        netPaise: 0,
      };
    }

    const caregiverMap = new Map();
    const fyMap = new Map();

    snap.docs.forEach((doc) => {
      const e = doc.data() || {};
      const status = (e.status || "held").toLowerCase();
      const grossPaise = Number(e.grossPaise || 0);
      const feePaise = Number(e.feePaise || 0);
      const tdsPaise = Number(e.tdsPaise || 0);
      const netPaise = Number(e.netPaise || 0);
      const cgId = normalizeId(e.caregiverId) || "unknown";
      const fy = e.financialYear || "Unknown";

      if (!byStatus[status]) {
        byStatus[status] = {
          count: 0,
          grossPaise: 0,
          feePaise: 0,
          tdsPaise: 0,
          netPaise: 0,
        };
      }
      byStatus[status].count += 1;
      byStatus[status].grossPaise += grossPaise;
      byStatus[status].feePaise += feePaise;
      byStatus[status].tdsPaise += tdsPaise;
      byStatus[status].netPaise += netPaise;

      if (status !== "reversed") {
        totals.count += 1;
        totals.grossPaise += grossPaise;
        totals.feePaise += feePaise;
        totals.tdsPaise += tdsPaise;
        totals.netPaise += netPaise;

        if (!caregiverMap.has(cgId)) {
          caregiverMap.set(cgId, {
            caregiverId: cgId,
            grossPaise: 0,
            feePaise: 0,
            tdsPaise: 0,
            netPaise: 0,
            count: 0,
          });
        }
        const cgStats = caregiverMap.get(cgId);
        cgStats.count += 1;
        cgStats.grossPaise += grossPaise;
        cgStats.feePaise += feePaise;
        cgStats.tdsPaise += tdsPaise;
        cgStats.netPaise += netPaise;

        if (!fyMap.has(fy)) {
          fyMap.set(fy, {
            financialYear: fy,
            grossPaise: 0,
            feePaise: 0,
            tdsPaise: 0,
            netPaise: 0,
            count: 0,
          });
        }
        const fyStats = fyMap.get(fy);
        fyStats.count += 1;
        fyStats.grossPaise += grossPaise;
        fyStats.feePaise += feePaise;
        fyStats.tdsPaise += tdsPaise;
        fyStats.netPaise += netPaise;
      }
    });

    const cgIds = Array.from(caregiverMap.keys()).filter(
      (id) => id !== "unknown"
    );
    const nameMap = await batchFetchCaregiverNames(db, cgIds);

    const byCaregiver = Array.from(caregiverMap.values())
      .map((cg) => ({
        ...cg,
        caregiverName: nameMap.get(cg.caregiverId) || cg.caregiverId,
      }))
      .sort((a, b) => b.tdsPaise - a.tdsPaise);

    const byFinancialYear = Array.from(fyMap.values());

    return {
      totals,
      byStatus,
      byCaregiver,
      byFinancialYear,
    };
  }
);

exports.adminListServicePersonnel = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    await assertAdmin(request);
    const data = request.data || {};
    const limit = Math.max(1, Math.min(Number(data.limit || 50), 200));
    const startAfterId = typeof data.startAfter === "string" ? data.startAfter : null;

    // Do not order by createdAt at the Firestore query level because servicePersonnel
    // records without createdAt are completely excluded by Firestore indexes.
    let query = getDb()
      .collection("servicePersonnel")
      .limit(limit);

    if (startAfterId) {
      const cursor = await getDb().collection("servicePersonnel").doc(startAfterId).get();
      if (cursor.exists) {
        query = query.startAfter(cursor);
      }
    }

    const snap = await query.get();
    // Merge the admin approval flag from the users doc (adminApproveCaregiver
    // writes it there) so the panel shows + toggles one consistent signal.
    const ids = snap.docs.map((doc) => doc.id);
    const userRefs = ids.map((id) => getDb().collection("users").doc(id));
    const userSnaps =
      userRefs.length > 0 ? await getDb().getAll(...userRefs) : [];
    const userMap = new Map();
    for (const snap2 of userSnaps) {
      if (snap2.exists) {
        userMap.set(snap2.id, snap2.data() || {});
      }
    }

    const personnel = snap.docs.map((doc) => {
      const value = doc.data() || {};
      const userData = userMap.get(doc.id) || {};
      const createdAt =
        value.createdAt ||
        (doc.createTime ? doc.createTime.toDate().toISOString() : null);
      return {
        ...value,
        id: doc.id,
        createdAt,
        activation: value.activation || userData.activation || null,
        kyc: value.kyc || userData.kyc || null,
        isApproved:
          value.isApproved === true || userData.isApproved === true,
      };
    });

    return {
      personnel,
      lastId: snap.docs.length === limit ? snap.docs[snap.docs.length - 1].id : null,
      hasMore: snap.docs.length === limit,
    };
  }
);

exports.adminUpdateServicePersonnel = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    const adminContext = await getAdminContext(request);
    const personnelId = normalizeId(request.data?.personnelId);
    const updates = request.data?.updates || {};

    if (!personnelId) {
      throw new HttpsError("invalid-argument", "personnelId required");
    }

    const allowed = [
      "name",
      "phone",
      "isAvailable",
      "isApproved",
      "rating",
      "city",
      "state",
      "address",
      "serviceIds",
      "partnerId",
      "isActive",
      "profileImage",
      "visitsCompleted",
      "experienceYears",
    ];
    const primaryOnlyFields = ["visitsCompleted", "experienceYears"];

    const requestedPrimaryOnly = primaryOnlyFields.filter((key) =>
      Object.prototype.hasOwnProperty.call(updates, key)
    );
    if (requestedPrimaryOnly.length > 0 && !adminContext.isPrimary) {
      throw new HttpsError(
        "permission-denied",
        "Only primary admins can update visits completed and experience years"
      );
    }

    const filtered = {
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    for (const key of allowed) {
      if (Object.prototype.hasOwnProperty.call(updates, key)) {
        filtered[key] = updates[key];
      }
    }

    if (Object.prototype.hasOwnProperty.call(filtered, "visitsCompleted")) {
      const visits = Number(filtered.visitsCompleted);
      if (!Number.isFinite(visits) || visits < 0) {
        throw new HttpsError(
          "invalid-argument",
          "visitsCompleted must be a non-negative number"
        );
      }
      filtered.visitsCompleted = Math.floor(visits);
    }

    if (Object.prototype.hasOwnProperty.call(filtered, "experienceYears")) {
      const years = Number(filtered.experienceYears);
      if (!Number.isFinite(years) || years < 0) {
        throw new HttpsError(
          "invalid-argument",
          "experienceYears must be a non-negative number"
        );
      }
      filtered.experienceYears = Number(years.toFixed(1));
    }

    const db = getDb();
    const personnelRef = db.collection("servicePersonnel").doc(personnelId);
    await db.runTransaction(async (tx) => {
      const personnelSnap = await tx.get(personnelRef);
      if (!personnelSnap.exists) {
        throw new HttpsError("not-found", "Service personnel not found");
      }

      const before = personnelSnap.data() || {};
      tx.set(personnelRef, filtered, { merge: true });
      const after = {
        ...before,
        ...stripAuditInternalFields(filtered),
      };
      const auditRef = db.collection("admin_audit_logs").doc();
      tx.set(
        auditRef,
        createAuditRecord({
          request,
          adminContext,
          actionCategory: "PERSONNEL_UPDATE",
          targetEntityId: personnelId,
          targetEntityType: "servicepersonnel",
          previousState: stripAuditInternalFields(before),
          newState: stripAuditInternalFields(after),
        })
      );
    });

    await notifyUserChange(
      personnelId,
      "Profile Updated",
      "Your service personnel profile was updated by admin.",
      "profile_updated"
    );

    return { success: true };
  }
);

exports.adminDeleteServicePersonnel = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    const adminContext = await assertPrimaryAdmin(request);
    const personnelId = normalizeId(request.data?.personnelId);
    if (!personnelId) {
      throw new HttpsError("invalid-argument", "personnelId required");
    }

    const db = getDb();
    const personnelRef = db.collection("servicePersonnel").doc(personnelId);
    await db.runTransaction(async (tx) => {
      const personnelSnap = await tx.get(personnelRef);
      if (!personnelSnap.exists) {
        throw new HttpsError("not-found", "Service personnel not found");
      }

      const before = personnelSnap.data() || {};
      const mutation = {
        isActive: false,
        deletedAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      };
      tx.set(personnelRef, mutation, { merge: true });
      const after = {
        ...before,
        isActive: false,
      };

      const auditRef = db.collection("admin_audit_logs").doc();
      tx.set(
        auditRef,
        createAuditRecord({
          request,
          adminContext,
          actionCategory: "PERSONNEL_DELETE",
          targetEntityId: personnelId,
          targetEntityType: "servicepersonnel",
          previousState: stripAuditInternalFields(before),
          newState: stripAuditInternalFields(after),
        })
      );
    });

    await notifyUserChange(
      personnelId,
      "Account Deactivated",
      "Your service personnel account has been deactivated by admin.",
      "account_status"
    );

    return { success: true };
  }
);

exports.adminListPartners = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    await assertAdmin(request);
    const data = request.data || {};
    const limit = Math.max(1, Math.min(Number(data.limit || 100), 300));
    const startAfterId = typeof data.startAfter === "string" ? data.startAfter : null;

    let query = getDb().collection("whitelisted_partners").limit(limit);
    if (startAfterId) {
      const cursor = await getDb().collection("whitelisted_partners").doc(startAfterId).get();
      if (cursor.exists) {
        query = query.startAfter(cursor);
      }
    }

    const snap = await query.get();
    return {
      partners: snap.docs.map((doc) => ({ ...doc.data(), id: doc.id })),
      lastId: snap.docs.length === limit ? snap.docs[snap.docs.length - 1].id : null,
      hasMore: snap.docs.length === limit,
    };
  }
);

exports.adminUpsertPartner = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    // Partner whitelist gates who can sign into the partner portal - treat it
    // like a permission change, not routine data entry: primary admins only.
    const adminContext = await assertPrimaryAdmin(request);
    const adminEmail = adminContext.email;
    const email = normalizeEmail(request.data?.email);
    const isActive = request.data?.isActive !== false;

    if (!email) {
      throw new HttpsError("invalid-argument", "email required");
    }

    const db = getDb();
    const partnerRef = db.collection("whitelisted_partners").doc(email);
    await db.runTransaction(async (tx) => {
      const partnerSnap = await tx.get(partnerRef);
      const before = partnerSnap.exists ? (partnerSnap.data() || {}) : null;
      const mutation = {
        email,
        isActive,
        isEnabled: isActive,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedBy: adminEmail,
      };
      tx.set(partnerRef, mutation, { merge: true });
      const after = {
        ...(before || {}),
        email,
        isActive,
        isEnabled: isActive,
        updatedBy: adminEmail,
      };

      const auditRef = db.collection("admin_audit_logs").doc();
      tx.set(
        auditRef,
        createAuditRecord({
          request,
          adminContext,
          actionCategory: "PARTNER_UPSERT",
          targetEntityId: email,
          targetEntityType: "whitelisted_partners",
          previousState: stripAuditInternalFields(before),
          newState: stripAuditInternalFields(after),
        })
      );
    });

    return { success: true };
  }
);

exports.adminDeletePartner = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    const adminContext = await assertPrimaryAdmin(request);
    const email = normalizeEmail(request.data?.email);
    if (!email) {
      throw new HttpsError("invalid-argument", "email required");
    }
    const db = getDb();
    const partnerRef = db.collection("whitelisted_partners").doc(email);
    await db.runTransaction(async (tx) => {
      const partnerSnap = await tx.get(partnerRef);
      if (!partnerSnap.exists) {
        throw new HttpsError("not-found", "Partner not found");
      }
      const before = partnerSnap.data() || {};
      tx.delete(partnerRef);

      const auditRef = db.collection("admin_audit_logs").doc();
      tx.set(
        auditRef,
        createAuditRecord({
          request,
          adminContext,
          actionCategory: "PARTNER_DELETE",
          targetEntityId: email,
          targetEntityType: "whitelisted_partners",
          previousState: stripAuditInternalFields(before),
          newState: null,
        })
      );
    });
    return { success: true };
  }
);

exports.adminBulkUpsertPartners = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    // Same primary-only gate as single upserts: the whitelist controls portal access.
    const adminContext = await assertPrimaryAdmin(request);
    const adminEmail = adminContext.email;
    const rawEmails = request.data?.emails;
    const isActive = request.data?.isActive !== false;

    if (!Array.isArray(rawEmails) || rawEmails.length === 0) {
      throw new HttpsError("invalid-argument", "emails must be a non-empty array");
    }
    if (rawEmails.length > 500) {
      throw new HttpsError("invalid-argument", "Maximum of 500 emails allowed per request");
    }

    const skipped = [];
    const seen = new Set();
    const validEmails = [];

    for (const item of rawEmails) {
      const normalized = typeof item === "string" ? normalizeEmail(item) : "";
      if (!normalized || !normalized.includes("@")) {
        skipped.push(String(item || ""));
        continue;
      }
      if (!seen.has(normalized)) {
        seen.add(normalized);
        validEmails.push(normalized);
      }
    }

    const db = getDb();
    if (validEmails.length > 0) {
      const batch = db.batch();
      for (const email of validEmails) {
        const partnerRef = db.collection("whitelisted_partners").doc(email);
        batch.set(
          partnerRef,
          {
            email,
            isActive,
            isEnabled: isActive,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedBy: adminEmail,
          },
          { merge: true }
        );
      }
      await batch.commit();

      const auditRef = db.collection("admin_audit_logs").doc();
      await auditRef.set(
        createAuditRecord({
          request,
          adminContext,
          actionCategory: "PARTNER_BULK_UPSERT",
          targetEntityId: null,
          targetEntityType: "whitelisted_partners",
          previousState: null,
          newState: {
            count: validEmails.length,
            emails: validEmails,
          },
        })
      );
    }

    return {
      success: true,
      count: validEmails.length,
      skipped,
    };
  }
);

exports.adminBroadcastNotification = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    const adminContext = await getAdminContext(request);
    const data = request.data || {};
    const title = String(data.title || "").trim().slice(0, 120);
    const body = String(data.body || "").trim().slice(0, 1000);
    const targetRole = typeof data.targetRole === "string" ? data.targetRole.trim() : "";

    if (!title || !body) {
      throw new HttpsError("invalid-argument", "title and body required");
    }

    const db = getDb();
    let query = db.collection("users").select("role");
    if (targetRole) {
      query = db.collection("users").where("role", "==", targetRole).select("role");
    }

    const snap = await query.get();

    // Fan out in chunked batch writes instead of one awaited write per user.
    // A sequential loop times out mid-broadcast once the user base grows past a
    // few thousand (60s callable limit), leaving the rest of the audience
    // unnotified with no way to resume. 500 is Firestore's per-batch cap.
    const BATCH_SIZE = 500;
    let sent = 0;
    for (let i = 0; i < snap.docs.length; i += BATCH_SIZE) {
      const chunk = snap.docs.slice(i, i + BATCH_SIZE);
      const batch = db.batch();
      for (const doc of chunk) {
        const ref = db
          .collection("users")
          .doc(doc.id)
          .collection("notifications")
          .doc();
        batch.set(ref, {
          id: ref.id,
          type: "admin_broadcast",
          title,
          body,
          bookingId: null,
          isRead: false,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
          readAt: null,
          expiresAt: null,
        });
        sent += 1;
      }
      try {
        await batch.commit();
      } catch (error) {
        sent -= chunk.length;
        console.error("[adminBroadcastNotification] batch commit failed:", error);
      }
    }
    const failed = Math.max(0, snap.docs.length - sent);

    await writeAdminAuditLog({
      request,
      adminContext,
      actionCategory: "NOTIFICATION_BROADCAST",
      targetEntityId: targetRole || "all_users",
      targetEntityType: "notifications",
      previousState: null,
      newState: {
        title,
        body,
        targetRole: targetRole || null,
        sent,
        failed,
      },
    });

    return { sent, failed };
  }
);

exports.adminApproveCaregiver = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    const adminContext = await getAdminContext(request);
    const caregiverId = String(request.data?.caregiverId || "").trim();
    const approved = Boolean(request.data?.approved);
    if (!caregiverId) {
      throw new HttpsError("invalid-argument", "caregiverId required");
    }
    const db = getDb();
    const caregiverRef = db.collection("users").doc(caregiverId);
    await db.runTransaction(async (tx) => {
      const caregiverSnap = await tx.get(caregiverRef);
      if (!caregiverSnap.exists) {
        throw new HttpsError("not-found", "Caregiver not found");
      }

      const before = caregiverSnap.data() || {};
      tx.update(caregiverRef, {
        isApproved: approved,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      const after = {
        ...before,
        isApproved: approved,
      };

      const auditRef = db.collection("admin_audit_logs").doc();
      tx.set(
        auditRef,
        createAuditRecord({
          request,
          adminContext,
          actionCategory: "CAREGIVER_APPROVAL",
          targetEntityId: caregiverId,
          targetEntityType: "users",
          previousState: stripAuditInternalFields(before),
          newState: stripAuditInternalFields(after),
        })
      );
    });

    await sendPushNotification(
      caregiverId,
      approved ? "Application Approved" : "Application Update",
      approved ? "Your profile has been approved." : "Please contact support.",
      "account_status",
      null
    );

    return { success: true };
  }
);

// exports.adminAddAdmin removed: dead endpoint (superseded by grantAdminRole,
// which also provisions Auth users + temporary passwords). Zero callers.

exports.adminRemoveAdmin = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    const caller = await assertPrimaryAdmin(request);
    const email = String(request.data?.email || "").trim().toLowerCase();
    if (!email) {
      throw new HttpsError("invalid-argument", "email required");
    }
    if (email === caller.email) {
      throw new HttpsError("failed-precondition", "Cannot remove yourself");
    }
    if (email === ROOT_ADMIN_EMAIL) {
      throw new HttpsError("failed-precondition", "Root admin cannot be removed");
    }

    const db = getDb();
    const adminRoleRef = db.collection("admin_role_users").doc(email);

    await db.runTransaction(async (tx) => {
      const currentSnap = await tx.get(adminRoleRef);
      const before = currentSnap.exists ? (currentSnap.data() || {}) : null;
      // Decide on the FRESH in-transaction read: the previous pre-read made
      // the "only root removes primaries" check racy against concurrent role
      // changes (e.g. two primaries acting at once).
      const currentContext = toAdminContext(email, before || {});
      if (currentContext.isPrimary && !caller.isRoot) {
        throw new HttpsError(
          "permission-denied",
          "Only root admin can remove another primary admin"
        );
      }
      tx.set(
        adminRoleRef,
        {
          isActive: false,
          adminType: currentContext.adminType,
          isRoot: currentContext.isRoot,
          removedAt: admin.firestore.FieldValue.serverTimestamp(),
          removedBy: caller.email,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      const after = {
        ...(before || {}),
        isActive: false,
        adminType: currentContext.adminType,
        isRoot: currentContext.isRoot,
        removedBy: caller.email,
      };

      const auditRef = db.collection("admin_audit_logs").doc();
      tx.set(
        auditRef,
        createAuditRecord({
          request,
          adminContext: caller,
          actionCategory: "ROLE_CHANGE",
          targetEntityId: email,
          targetEntityType: "admin_role_users",
          previousState: stripAuditInternalFields(before),
          newState: stripAuditInternalFields(after),
        })
      );
    });

    return { success: true };
  }
);

exports.adminListAdmins = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    const caller = await getAdminContext(request);
    const limit = Math.max(
      1,
      Math.min(Number(request.data?.limit || 100), 300)
    );

    const snap = await getDb()
      .collection("admin_role_users")
      .where("isActive", "==", true)
      .limit(limit)
      .get();

    const admins = await Promise.all(
      snap.docs.map(async (doc) => {
        const value = doc.data() || {};
        const email = String(value.email || doc.id || "").trim().toLowerCase();
        let uid = "";
        try {
          const user = await admin.auth().getUserByEmail(email);
          uid = user.uid;
        } catch (_) {
        }
        return {
          id: doc.id,
          email,
          uid,
          isActive: value.isActive === true,
          mustChangePassword: value.mustChangePassword === true,
          adminType: toAdminContext(email, value).adminType,
          isPrimary: toAdminContext(email, value).isPrimary,
          isRoot: toAdminContext(email, value).isRoot,
          canBeRemoved: email !== ROOT_ADMIN_EMAIL,
          addedBy: value.addedBy || "",
          addedAt: value.addedAt || null,
          updatedAt: value.updatedAt || null,
        };
      })
    );

    // Stable, index-free ordering (doc ID = email). The previous in-memory
    // timeline sort reordered a bounded list with no pagination value.
    admins.sort((a, b) => a.email.localeCompare(b.email));
    return {
      admins,
      caller,
      rootAdminEmail: ROOT_ADMIN_EMAIL,
    };
  }
);

exports.adminGetAdminAuthz = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    const caller = await getAdminContext(request, {
      allowPasswordResetRequired: true,
    });
    const claimRequiresPasswordReset = request.auth?.token?.passwordResetRequired === true;
    const requiresPasswordChange = caller.mustChangePassword || claimRequiresPasswordReset;
    return {
      email: caller.email,
      adminType: caller.adminType,
      isPrimary: caller.isPrimary,
      isSecondary: caller.isSecondary,
      isRoot: caller.isRoot,
      requiresPasswordChange,
      rootAdminEmail: ROOT_ADMIN_EMAIL,
      permissions: {
        canManageAdmins: caller.canManageAdmins,
        canDeleteAccounts: caller.canDeleteAccounts,
        canEditTransactions: false,
      },
    };
  }
);

exports.adminRegisterSession = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    const context = await getAdminContext(request, {
      skipSessionCheck: true,
      allowPasswordResetRequired: true,
    });
    const email = context.email;
    const uid = request.auth.uid;
    const data = request.data || {};
    const userAgent = String(data.userAgent || "").trim();

    const sessionId = crypto.randomUUID();
    const nowMillis = Date.now();
    const expiresAtMillis = nowMillis + ADMIN_SESSION_MAX_AGE_SECONDS * 1000;

    const db = getDb();
    await db.collection("admin_sessions").doc(email).set({
      sessionId,
      uid,
      loginAt: admin.firestore.FieldValue.serverTimestamp(),
      expiresAtMillis,
      userAgent,
    });

    const userRecord = await admin.auth().getUser(uid);
    const existingClaims = userRecord.customClaims || {};
    await admin.auth().setCustomUserClaims(uid, {
      ...existingClaims,
      adminSessionId: sessionId,
    });

    return {
      sessionId,
      expiresAtMillis,
    };
  }
);

exports.adminListAuditLogs = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    await assertPrimaryAdmin(request);

    const limit = Math.max(1, Math.min(Number(request.data?.limit || 100), 300));
    const startAfterId = normalizeId(request.data?.startAfterId);
    const db = getDb();

    // Optional inclusive lower bound on `timestamp`, in epoch millis. The admin UI
    // used to apply its date filter CLIENT-side over whatever rows happened to be
    // loaded, which forced a large page size and still only filtered the loaded
    // window. Filtering here makes the date range authoritative and lets the client
    // page normally. No composite index is needed: the inequality is on `timestamp`,
    // the same field the query already orders by.
    const sinceMillisRaw = Number(request.data?.sinceMillis);
    const sinceMillis =
      Number.isFinite(sinceMillisRaw) && sinceMillisRaw > 0 ? sinceMillisRaw : null;

    let query = db
      .collection("admin_audit_logs")
      .orderBy("timestamp", "desc")
      .limit(limit);

    if (sinceMillis) {
      query = query.where(
        "timestamp",
        ">=",
        admin.firestore.Timestamp.fromMillis(sinceMillis)
      );
    }

    if (startAfterId) {
      const cursor = await db.collection("admin_audit_logs").doc(startAfterId).get();
      if (cursor.exists) {
        query = query.startAfter(cursor);
      }
    }

    const snap = await query.get();
    return {
      logs: snap.docs.map((doc) => ({ ...doc.data(), id: doc.id })),
      lastId: snap.docs.length === limit ? snap.docs[snap.docs.length - 1].id : null,
      hasMore: snap.docs.length === limit,
    };
  }
);

exports.grantAdminRole = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    const caller = await assertPrimaryAdmin(request);

    const requestedEmail = normalizeEmail(request.data?.email);
    const requestedUid = normalizeId(request.data?.uid);
    const requestedAdminType = normalizeAdminType(request.data?.adminType) || "secondary";

    if (!requestedEmail && !requestedUid) {
      throw new HttpsError("invalid-argument", "Provide target email or uid");
    }

    let userRecord;
    let generatedPassword = null;
    try {
      userRecord = requestedUid
        ? await admin.auth().getUser(requestedUid)
        : await admin.auth().getUserByEmail(requestedEmail);
    } catch (error) {
      const authCode = String(error?.code || "");
      const userNotFound = authCode === "auth/user-not-found";
      if (!userNotFound) {
        throw new HttpsError("internal", "Failed to resolve target auth user");
      }

      if (requestedUid) {
        throw new HttpsError("not-found", "Target auth user not found");
      }
      if (!requestedEmail) {
        throw new HttpsError(
          "invalid-argument",
          "Email is required when creating a new administrator login"
        );
      }

      generatedPassword = generateTemporaryPassword();
      try {
        userRecord = await admin.auth().createUser({
          email: requestedEmail,
          password: generatedPassword,
          disabled: false,
          emailVerified: true,
        });
      } catch (createError) {
        throw new HttpsError(
          "internal",
          `Failed to create administrator login: ${createError?.message || "unknown error"}`
        );
      }
    }

    // An existing auth user (e.g. one who only ever signed in via Google) may have
    // no "password" provider at all. The admin console is email/password only, so
    // without a password credential they'd have admin rights but no way to log in.
    const hasPasswordProvider = (userRecord.providerData || []).some(
      (p) => p.providerId === "password"
    );
    if (!generatedPassword && !hasPasswordProvider) {
      generatedPassword = generateTemporaryPassword();
      try {
        userRecord = await admin.auth().updateUser(userRecord.uid, {
          password: generatedPassword,
        });
      } catch (updateError) {
        throw new HttpsError(
          "internal",
          `Failed to set administrator login password: ${updateError?.message || "unknown error"}`
        );
      }
    }

    const targetUid = userRecord.uid;
    const targetEmail = normalizeEmail(userRecord.email || requestedEmail);

    if (!targetEmail) {
      throw new HttpsError(
        "failed-precondition",
        "Target user must have a valid email"
      );
    }

    if (targetEmail === ROOT_ADMIN_EMAIL && requestedAdminType !== "primary") {
      throw new HttpsError(
        "failed-precondition",
        "Root admin must always stay primary"
      );
    }

    const db = getDb();
    const userRef = db.collection("users").doc(targetUid);
    const adminRoleRef = db.collection("admin_role_users").doc(targetEmail);
    const resolvedAdminType = targetEmail === ROOT_ADMIN_EMAIL ? "primary" : requestedAdminType;
    const mustChangePassword = Boolean(generatedPassword);
    await db.runTransaction(async (tx) => {
      const [userSnap, roleSnap] = await Promise.all([
        tx.get(userRef),
        tx.get(adminRoleRef),
      ]);

      const previousUser = userSnap.exists ? (userSnap.data() || {}) : null;
      const previousRole = roleSnap.exists ? (roleSnap.data() || {}) : null;

      tx.set(
        userRef,
        {
          role: "admin",
          isActive: true,
          email: targetEmail,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      tx.set(
        adminRoleRef,
        {
          email: targetEmail,
          uid: targetUid,
          adminType: resolvedAdminType,
          isRoot: targetEmail === ROOT_ADMIN_EMAIL,
          isActive: true,
          mustChangePassword,
          addedBy: caller.email,
          addedAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      const auditRef = db.collection("admin_audit_logs").doc();
      tx.set(
        auditRef,
        createAuditRecord({
          request,
          adminContext: caller,
          actionCategory: "ROLE_CHANGE",
          targetEntityId: targetUid,
          targetEntityType: "users",
          previousState: {
            user: stripAuditInternalFields(previousUser),
            roleEntry: stripAuditInternalFields(previousRole),
          },
          newState: {
            user: {
              ...(previousUser || {}),
              role: "admin",
              isActive: true,
              email: targetEmail,
            },
            roleEntry: {
              ...(previousRole || {}),
              email: targetEmail,
              uid: targetUid,
              adminType: resolvedAdminType,
              isRoot: targetEmail === ROOT_ADMIN_EMAIL,
              isActive: true,
              mustChangePassword,
              addedBy: caller.email,
            },
          },
        })
      );
    });

    const existingClaims = userRecord.customClaims || {};
    await admin.auth().setCustomUserClaims(targetUid, {
      ...existingClaims,
      admin: true,
      role: "admin",
      passwordResetRequired: mustChangePassword,
    });

    return {
      success: true,
      uid: targetUid,
      email: targetEmail,
      adminType: resolvedAdminType,
      passwordGenerated: Boolean(generatedPassword),
      temporaryPassword: generatedPassword,
    };
  }
);

exports.adminSetInitialPassword = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    const caller = await getAdminContext(request, {
      allowPasswordResetRequired: true,
    });

    if (!request.auth?.uid) {
      throw new HttpsError("unauthenticated", "Login required");
    }

    const newPassword = validateAdminPassword(request.data?.newPassword);
    const shouldBeRequired = caller.mustChangePassword ||
      request.auth.token?.passwordResetRequired === true;

    if (!shouldBeRequired) {
      return {
        success: true,
        updated: false,
        message: "Initial password update is not required",
      };
    }

    const db = getDb();
    const userRef = db.collection("users").doc(request.auth.uid);
    const adminRoleRef = db.collection("admin_role_users").doc(caller.email);

    await admin.auth().updateUser(request.auth.uid, {
      password: newPassword,
    });

    const targetUserRecord = await admin.auth().getUser(request.auth.uid);
    const existingClaims = targetUserRecord.customClaims || {};
    await admin.auth().setCustomUserClaims(request.auth.uid, {
      ...existingClaims,
      admin: true,
      role: "admin",
      passwordResetRequired: false,
    });

    await db.runTransaction(async (tx) => {
      const [userSnap, roleSnap] = await Promise.all([
        tx.get(userRef),
        tx.get(adminRoleRef),
      ]);

      const previousUser = userSnap.exists ? (userSnap.data() || {}) : null;
      const previousRole = roleSnap.exists ? (roleSnap.data() || {}) : null;

      tx.set(
        userRef,
        {
          mustChangePassword: false,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      tx.set(
        adminRoleRef,
        {
          mustChangePassword: false,
          passwordUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      const auditRef = db.collection("admin_audit_logs").doc();
      tx.set(
        auditRef,
        createAuditRecord({
          request,
          adminContext: caller,
          actionCategory: "SECURITY_PASSWORD_UPDATE",
          targetEntityId: request.auth.uid,
          targetEntityType: "users",
          previousState: {
            user: stripAuditInternalFields(previousUser),
            roleEntry: stripAuditInternalFields(previousRole),
          },
          newState: {
            user: {
              ...(previousUser || {}),
            },
            roleEntry: {
              ...(previousRole || {}),
              mustChangePassword: false,
            },
          },
        })
      );
    });

    return {
      success: true,
      updated: true,
      message: "Password updated successfully",
    };
  }
);

exports.adminResolveId = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    await assertAdmin(request);
    const data = request.data || {};
    const rawQuery = String(data.query || "").trim();
    if (!rawQuery) {
      throw new HttpsError("invalid-argument", "Query string cannot be empty");
    }
    // Reject path separators — Firestore interprets '/' as a subcollection path,
    // which could resolve to unexpected collections.
    if (rawQuery.includes("/")) {
      throw new HttpsError("invalid-argument", "Query cannot contain path separators (/)");
    }

    const db = getDb();
    const queryUpper = rawQuery.toUpperCase();
    const results = [];

    // 1. Direct doc lookups in collections
    const [bookingDoc, txDoc, userDoc, caregiverDoc] = await Promise.all([
      db.collection("bookings").doc(rawQuery).get().catch(() => ({ exists: false })),
      db.collection("transactions").doc(rawQuery).get().catch(() => ({ exists: false })),
      db.collection("users").doc(rawQuery).get().catch(() => ({ exists: false })),
      db.collection("servicePersonnel").doc(rawQuery).get().catch(() => ({ exists: false })),
    ]);

    if (bookingDoc && bookingDoc.exists) {
      const d = bookingDoc.data() || {};
      const displayId =
        d.displayId ||
        d.supportCode ||
        `GC-${bookingDoc.id.substring(bookingDoc.id.length - 6).toUpperCase()}`;
      results.push({
        entityType: "booking",
        id: bookingDoc.id,
        displayId,
        title: `${d.serviceName || "Booking"} (${d.status || "unknown"})`,
        subtitle: `User: ${d.userName || d.userId || "N/A"} | Caregiver: ${d.servicePersonnelName || "None"}`,
        status: d.status,
        route: `/bookings?search=${bookingDoc.id}`,
        related: {
          bookingId: bookingDoc.id,
          displayId,
          userId: d.userId,
          caregiverId: d.servicePersonnelId || d.caregiverId,
          transactionId: d.transactionId,
          paymentId: d.paymentId,
        },
      });
    }

    if (txDoc && txDoc.exists) {
      const d = txDoc.data() || {};
      const displayId =
        d.displayId ||
        `TX-${txDoc.id.substring(txDoc.id.length - 6).toUpperCase()}`;
      results.push({
        entityType: "transaction",
        id: txDoc.id,
        displayId,
        title: `Payment ₹${(Number(d.amount || d.amountPaise || 0) / (d.amountPaise ? 100 : 1)).toFixed(2)} (${d.status || "unknown"})`,
        subtitle: `Booking: ${d.bookingId || "N/A"} | Provider: ${d.providerPaymentId || d.paymentId || "N/A"}`,
        status: d.status,
        route: `/transactions?search=${txDoc.id}`,
        related: {
          transactionId: txDoc.id,
          displayId,
          bookingId: d.bookingId,
          userId: d.userId,
          providerPaymentId: d.providerPaymentId || d.paymentId,
        },
      });
    }

    if (userDoc && userDoc.exists) {
      const d = userDoc.data() || {};
      results.push({
        entityType: "user",
        id: userDoc.id,
        displayId: d.name || userDoc.id,
        title: `${d.name || "Customer"} (${d.role || "user"})`,
        subtitle: `Phone: ${d.phone || "N/A"} | Email: ${d.email || "N/A"}`,
        status: d.status || "active",
        route: `/users?search=${userDoc.id}`,
        related: {
          userId: userDoc.id,
          phone: d.phone,
          email: d.email,
        },
      });
    }

    if (caregiverDoc && caregiverDoc.exists) {
      const d = caregiverDoc.data() || {};
      results.push({
        entityType: "caregiver",
        id: caregiverDoc.id,
        displayId:
          d.name ||
          `CP-${caregiverDoc.id.substring(caregiverDoc.id.length - 6).toUpperCase()}`,
        title: `${d.name || "Caregiver"} (${d.isAvailable ? "Available" : "Busy"})`,
        subtitle: `Phone: ${d.phone || "N/A"} | Rating: ${d.rating || "5.0"}`,
        status: d.isActive ? "active" : "inactive",
        route: `/caregivers?search=${caregiverDoc.id}`,
        related: {
          caregiverId: caregiverDoc.id,
          phone: d.phone,
          email: d.email,
        },
      });
    }

    // 2. Query lookups by displayId / providerPaymentId / phone / email
    if (results.length === 0) {
      const cleanNum = rawQuery.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
      const queryGC = cleanNum.startsWith("GC") ? rawQuery.toUpperCase() : `GC-${cleanNum}`;
      const queryTX = cleanNum.startsWith("TX") ? rawQuery.toUpperCase() : `TX-${cleanNum}`;
      const bookingDisplayQueries = Array.from(new Set([queryUpper, queryGC, cleanNum])).filter(Boolean);
      const txDisplayQueries = Array.from(new Set([queryUpper, queryTX, cleanNum])).filter(Boolean);

      const [
        bookingQuery,
        txQuery,
        txProviderQuery,
        userPhoneQuery,
        userEmailQuery,
        caregiverPhoneQuery,
      ] = await Promise.all([
        db.collection("bookings").where("displayId", "in", bookingDisplayQueries).limit(5).get().catch(() => ({ docs: [] })),
        db.collection("transactions").where("displayId", "in", txDisplayQueries).limit(5).get().catch(() => ({ docs: [] })),
        db.collection("transactions").where("providerPaymentId", "==", rawQuery).limit(5).get().catch(() => ({ docs: [] })),
        db.collection("users").where("phone", "==", rawQuery).limit(5).get().catch(() => ({ docs: [] })),
        db.collection("users").where("email", "==", rawQuery.toLowerCase()).limit(5).get().catch(() => ({ docs: [] })),
        db.collection("servicePersonnel").where("phone", "==", rawQuery).limit(5).get().catch(() => ({ docs: [] })),
      ]);

      for (const doc of bookingQuery.docs) {
        const d = doc.data() || {};
        const displayId =
          d.displayId ||
          `GC-${doc.id.substring(doc.id.length - 6).toUpperCase()}`;
        results.push({
          entityType: "booking",
          id: doc.id,
          displayId,
          title: `${d.serviceName || "Booking"} (${d.status || "unknown"})`,
          subtitle: `User: ${d.userName || d.userId || "N/A"} | Caregiver: ${d.servicePersonnelName || "None"}`,
          status: d.status,
          route: `/bookings?search=${doc.id}`,
          related: {
            bookingId: doc.id,
            displayId,
            userId: d.userId,
            caregiverId: d.servicePersonnelId || d.caregiverId,
            transactionId: d.transactionId,
            paymentId: d.paymentId,
          },
        });
      }

      for (const doc of [...txQuery.docs, ...txProviderQuery.docs]) {
        if (results.some((r) => r.id === doc.id)) continue;
        const d = doc.data() || {};
        const displayId =
          d.displayId ||
          `TX-${doc.id.substring(doc.id.length - 6).toUpperCase()}`;
        results.push({
          entityType: "transaction",
          id: doc.id,
          displayId,
          title: `Payment ₹${(Number(d.amount || d.amountPaise || 0) / (d.amountPaise ? 100 : 1)).toFixed(2)} (${d.status || "unknown"})`,
          subtitle: `Booking: ${d.bookingId || "N/A"} | Provider: ${d.providerPaymentId || d.paymentId || "N/A"}`,
          status: d.status,
          route: `/transactions?search=${doc.id}`,
          related: {
            transactionId: doc.id,
            displayId,
            bookingId: d.bookingId,
            userId: d.userId,
            providerPaymentId: d.providerPaymentId || d.paymentId,
          },
        });
      }

      for (const doc of [...userPhoneQuery.docs, ...userEmailQuery.docs]) {
        if (results.some((r) => r.id === doc.id)) continue;
        const d = doc.data() || {};
        results.push({
          entityType: "user",
          id: doc.id,
          displayId: d.name || doc.id,
          title: `${d.name || "Customer"} (${d.role || "user"})`,
          subtitle: `Phone: ${d.phone || "N/A"} | Email: ${d.email || "N/A"}`,
          status: d.status || "active",
          route: `/users?search=${doc.id}`,
          related: {
            userId: doc.id,
            phone: d.phone,
            email: d.email,
          },
        });
      }

      for (const doc of caregiverPhoneQuery.docs) {
        if (results.some((r) => r.id === doc.id)) continue;
        const d = doc.data() || {};
        results.push({
          entityType: "caregiver",
          id: doc.id,
          displayId:
            d.name ||
            `CP-${doc.id.substring(doc.id.length - 6).toUpperCase()}`,
          title: `${d.name || "Caregiver"} (${d.isAvailable ? "Available" : "Busy"})`,
          subtitle: `Phone: ${d.phone || "N/A"} | Rating: ${d.rating || "5.0"}`,
          status: d.isActive ? "active" : "inactive",
          route: `/caregivers?search=${doc.id}`,
          related: {
            caregiverId: doc.id,
            phone: d.phone,
            email: d.email,
          },
        });
      }
    }

    return {
      query: rawQuery,
      found: results.length > 0,
      count: results.length,
      results,
    };
  }
);

exports.adminBackfillDisplayIds = onCall(
  { region: "asia-south1" },
  async (request) => {
    const adminCtx = await assertPrimaryAdmin(request);
    const db = getDb();
    const serverTimestamp = admin.firestore.FieldValue.serverTimestamp;

    // Checkpointed, cursor-paged backfill. The previous implementation did a
    // single unbounded get() over BOTH collections and would time out mid-run
    // on large datasets with no way to resume - and no record of what it had
    // already rewritten. Progress persists in config/backfill_display_ids so
    // re-running the callable continues where it stopped.
    const checkpointRef = db.collection("config").doc("backfill_display_ids");

    async function backfillCollection(collectionName, prefix, skipFields) {
      const cpSnap = await checkpointRef.get();
      let cursorId = (cpSnap.data() || {})[collectionName]?.cursorId || null;
      let updated = 0;
      const PAGE_SIZE = 300;

      for (;;) {
        let query = db
          .collection(collectionName)
          .orderBy(admin.firestore.FieldPath.documentId())
          .limit(PAGE_SIZE);
        if (cursorId) {
          const cursorSnap = await db.collection(collectionName).doc(cursorId).get();
          if (!cursorSnap.exists) {
            break; // collection changed under us - restart this phase safely
          }
          query = query.startAfter(cursorSnap);
        }

        const snap = await query.get();
        if (snap.empty) {
          break;
        }

        let batch = db.batch();
        let pending = 0;
        for (const doc of snap.docs) {
          cursorId = doc.id;
          const data = doc.data() || {};
          if (!data.displayId && skipFields.every((field) => !data[field])) {
            batch.update(doc.ref, {
              displayId: `${prefix}-${doc.id.slice(-6).toUpperCase()}`,
              updatedAt: serverTimestamp(),
            });
            updated += 1;
            pending += 1;
          }
          if (pending >= 400) {
            await batch.commit();
            batch = db.batch();
            pending = 0;
          }
        }
        if (pending > 0) {
          await batch.commit();
        }

        // Persist progress only after the page's writes are committed.
        await checkpointRef.set(
          { [collectionName]: { cursorId, updatedAt: serverTimestamp() } },
          { merge: true }
        );

        if (snap.docs.length < PAGE_SIZE) {
          break;
        }
      }

      // Phase complete - clear its checkpoint.
      await checkpointRef.set(
        { [collectionName]: admin.firestore.FieldValue.delete() },
        { merge: true }
      );
      return updated;
    }

    const updatedBookings = await backfillCollection("bookings", "GC", ["supportCode"]);
    const updatedTransactions = await backfillCollection("transactions", "TX", []);

    await writeAdminAuditLog({
      request,
      adminContext: adminCtx,
      actionCategory: "SYSTEM_BACKFILL",
      targetEntityId: "firestore_migration",
      targetEntityType: "system",
      previousState: null,
      newState: { updatedBookings, updatedTransactions },
    });

    return {
      success: true,
      updatedBookings,
      updatedTransactions,
    };
  }
);

exports.adminListIssues = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    await assertAdmin(request);
    const data = request.data || {};
    const status = typeof data.status === "string" && data.status.trim() ? data.status.trim().toLowerCase() : null;
    const category = typeof data.category === "string" && data.category.trim() ? data.category.trim().toLowerCase() : null;
    const severity = typeof data.severity === "string" && data.severity.trim() ? data.severity.trim().toLowerCase() : null;
    const search = typeof data.search === "string" ? data.search.trim().toLowerCase() : "";
    const limit = Math.max(1, Math.min(Number(data.limit || 50), 100));
    const startAfterId = typeof data.startAfter === "string" ? data.startAfter : null;

    const db = getDb();
    let query = db.collection("issues");

    if (status && status !== "all") {
      query = query.where("status", "==", status);
    }
    if (category && category !== "all") {
      query = query.where("category", "==", category);
    }
    if (severity && severity !== "all") {
      query = query.where("severity", "==", severity);
    }

    query = query.orderBy("createdAt", "desc");

    if (startAfterId) {
      const cursor = await db.collection("issues").doc(startAfterId).get();
      if (cursor.exists) {
        query = query.startAfter(cursor);
      }
    }

    let snap;
    try {
      snap = await query.limit(limit + 1).get();
    } catch (err) {
      // Surface index / query errors explicitly — do NOT silently fall back to
      // an unfiltered result, which would return wrong data to admins and hide
      // missing composite index deployments.
      console.error("[adminListIssues] Query failed:", err.message);
      throw new HttpsError(
        "internal",
        `Issues query failed: ${err.message}. Ensure all required Firestore composite indexes are deployed.`
      );
    }

    const hasMore = snap.docs.length > limit;
    const docs = hasMore ? snap.docs.slice(0, limit) : snap.docs;

    let issues = docs.map((doc) => {
      const d = doc.data() || {};
      return {
        id: doc.id,
        displayId: d.displayId || `ISS-${doc.id.substring(doc.id.length - 6).toUpperCase()}`,
        category: d.category || "customer_report",
        severity: d.severity || "medium",
        status: d.status || "open",
        referenceId: d.referenceId || "",
        referenceDisplayId: d.referenceDisplayId || null,
        referenceType: d.referenceType || "booking",
        title: d.title || "Untitled Issue",
        description: d.description || "",
        metadata: d.metadata || {},
        reportedBy: d.reportedBy || null,
        assignedTo: d.assignedTo || null,
        resolutionNotes: d.resolutionNotes || null,
        resolvedAt: d.resolvedAt ? (d.resolvedAt.toDate ? d.resolvedAt.toDate().toISOString() : d.resolvedAt) : null,
        resolvedBy: d.resolvedBy || null,
        createdAt: d.createdAt ? (d.createdAt.toDate ? d.createdAt.toDate().toISOString() : d.createdAt) : null,
        updatedAt: d.updatedAt ? (d.updatedAt.toDate ? d.updatedAt.toDate().toISOString() : d.updatedAt) : null,
      };
    });

    if (search) {
      issues = issues.filter((iss) => {
        return (
          iss.displayId.toLowerCase().includes(search) ||
          iss.referenceId.toLowerCase().includes(search) ||
          (iss.referenceDisplayId && iss.referenceDisplayId.toLowerCase().includes(search)) ||
          iss.title.toLowerCase().includes(search) ||
          iss.description.toLowerCase().includes(search) ||
          (iss.assignedTo && iss.assignedTo.toLowerCase().includes(search))
        );
      });
    }

    return {
      issues,
      lastId: docs.length > 0 ? docs[docs.length - 1].id : null,
      hasMore,
    };
  }
);

exports.adminGetIssuesSummary = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    await assertAdmin(request);
    const db = getDb();

    // count() aggregations bill ~1 document read each regardless of how many
    // issues match; the previous version fetched EVERY open + in_review issue
    // document twice per dashboard load just to tally sizes and flags.
    const unresolvedStatuses = ["open", "in_review"];
    try {
      const [
        openAgg,
        inReviewAgg,
        criticalAgg,
        noShowAgg,
        refundFailedAgg,
        payoutFailedAgg,
      ] = await Promise.all([
        db.collection("issues").where("status", "==", "open").count().get(),
        db.collection("issues").where("status", "==", "in_review").count().get(),
        db
          .collection("issues")
          .where("status", "in", unresolvedStatuses)
          .where("severity", "==", "critical")
          .count()
          .get(),
        db
          .collection("issues")
          .where("status", "in", unresolvedStatuses)
          .where("category", "==", "caregiver_noshow")
          .count()
          .get(),
        db
          .collection("issues")
          .where("status", "in", unresolvedStatuses)
          .where("category", "==", "refund_failed")
          .count()
          .get(),
        db
          .collection("issues")
          .where("status", "in", unresolvedStatuses)
          .where("category", "==", "payout_failed")
          .count()
          .get(),
      ]);

      const openCount = openAgg.data().count;
      const inReviewCount = inReviewAgg.data().count;

      return {
        openCount,
        inReviewCount,
        unresolvedTotal: openCount + inReviewCount,
        criticalCount: criticalAgg.data().count,
        noShowCount: noShowAgg.data().count,
        refundFailedCount: refundFailedAgg.data().count,
        payoutFailedCount: payoutFailedAgg.data().count,
      };
    } catch (err) {
      console.warn("[adminGetIssuesSummary] aggregation error:", err.message);
      return {
        openCount: 0,
        inReviewCount: 0,
        unresolvedTotal: 0,
        criticalCount: 0,
        noShowCount: 0,
        refundFailedCount: 0,
        payoutFailedCount: 0,
      };
    }
  }
);

exports.adminUpdateIssue = onCall(
  {
    enforceAppCheck: false,
    cors: true,
  },
  async (request) => {
    const adminCtx = await getAdminContext(request);
    const data = request.data || {};
    const issueId = typeof data.issueId === "string" ? data.issueId.trim() : "";
    const status = typeof data.status === "string" ? data.status.trim().toLowerCase() : "";
    const assignedTo = typeof data.assignedTo === "string" ? data.assignedTo.trim() : null;
    const resolutionNotes = typeof data.resolutionNotes === "string" ? data.resolutionNotes.trim() : null;

    if (!issueId) {
      throw new HttpsError("invalid-argument", "issueId is required");
    }

    const validStatuses = ["open", "in_review", "resolved", "dismissed"];
    if (status && !validStatuses.includes(status)) {
      throw new HttpsError("invalid-argument", `Invalid status: ${status}`);
    }

    const db = getDb();
    const issueRef = db.collection("issues").doc(issueId);
    const issueSnap = await issueRef.get();

    if (!issueSnap.exists) {
      throw new HttpsError("not-found", `Issue ${issueId} not found`);
    }

    const currentData = issueSnap.data() || {};
    const updatePayload = {
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    if (status) {
      updatePayload.status = status;
      if (status === "resolved" || status === "dismissed") {
        updatePayload.resolvedAt = admin.firestore.FieldValue.serverTimestamp();
        updatePayload.resolvedBy = adminCtx.email;
      } else if (status === "open" || status === "in_review") {
        updatePayload.resolvedAt = null;
        updatePayload.resolvedBy = null;
      }
    }

    if (assignedTo !== undefined) {
      updatePayload.assignedTo = assignedTo;
    }

    if (resolutionNotes !== undefined) {
      updatePayload.resolutionNotes = resolutionNotes;
    }

    // Update the issue and its summary counter ATOMICALLY: previously the
    // counter increment was fire-and-forget behind the update, so a failure
    // (or concurrent edit) silently drifted the sidebar badge from reality.
    await db.runTransaction(async (tx) => {
      const freshSnap = await tx.get(issueRef);
      if (!freshSnap.exists) {
        throw new HttpsError("not-found", `Issue ${issueId} not found`);
      }
      const currentData = freshSnap.data() || {};
      tx.update(issueRef, updatePayload);

      if (status && status !== currentData.status) {
        const prevOpen = currentData.status === "open";
        const prevInReview = currentData.status === "in_review";
        const nowOpen = status === "open";
        const nowInReview = status === "in_review";
        const counterUpdate = {};
        if (prevOpen && !nowOpen) counterUpdate.openCount = admin.firestore.FieldValue.increment(-1);
        if (!prevOpen && nowOpen) counterUpdate.openCount = admin.firestore.FieldValue.increment(1);
        if (prevInReview && !nowInReview) counterUpdate.inReviewCount = admin.firestore.FieldValue.increment(-1);
        if (!prevInReview && nowInReview) counterUpdate.inReviewCount = admin.firestore.FieldValue.increment(1);
        if (Object.keys(counterUpdate).length > 0) {
          counterUpdate.updatedAt = admin.firestore.FieldValue.serverTimestamp();
          tx.set(
            db.collection("counters").doc("issues"),
            counterUpdate,
            { merge: true }
          );
        }
      }
    });

    await writeAdminAuditLog({
      request,
      adminContext: adminCtx,
      actionCategory: "ISSUE_UPDATE",
      targetEntityId: issueId,
      targetEntityType: "issue",
      previousState: {
        status: currentData.status ?? null,
        assignedTo: currentData.assignedTo ?? null,
        resolutionNotes: currentData.resolutionNotes ?? null,
      },
      newState: {
        status: status || currentData.status || null,
        assignedTo: assignedTo !== null ? assignedTo : (currentData.assignedTo ?? null),
        resolutionNotes: resolutionNotes !== null ? resolutionNotes : (currentData.resolutionNotes ?? null),
      },
    });

    return {
      success: true,
      issueId,
      status: status || currentData.status,
    };
  }
);

// ---------------------------------------------------------------------------
// Exported auth helpers — consumed by cms.js and other modules that need the
// full admin authentication pipeline (8-h session check, single-active-session,
// forced password-change gate) without duplicating it.
// ---------------------------------------------------------------------------
exports.getAdminContext = getAdminContext;
exports.assertPrimaryAdmin = assertPrimaryAdmin;
// Admin-role check + audit writer for modules owning their own admin callables
// (e.g. caregiver_deletion.js) so they don't re-import weaker local copies.
exports.assertAdmin = assertAdmin;
exports.writeAdminAuditLog = writeAdminAuditLog;
