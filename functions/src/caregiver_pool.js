/**
 * Shared caregiver-pool predicates and location resolution.
 *
 * Extracted from bookings.js so payments.js can reuse the exact same
 * eligibility rules for the pre-payment fulfillment gate without a circular
 * require (bookings.js <-> payments.js). Pure logic + Firestore reads only;
 * no callable definitions here.
 */

const { haversineKm, isValidCoordinatePair, roundDistanceKm } = require("../lib/geo");

const K_DAY_SLOTS = [
  "08:00", "09:00", "10:00", "11:00", "12:00", "13:00",
  "14:00", "15:00", "16:00", "17:00", "18:00", "19:00", "20:00",
];
const SLOT_COOLDOWN_MS = 30 * 60 * 1000;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

const TEST_ACCOUNT_IDS = new Set([
  "HFi2NVsk3YZx73oQfQ1pIZTZYJM2",
  "b149LCBYhgW6cfbPfULZhEwFHZh2",
  "test-vendor-data-123",
]);
const TEST_ACCOUNT_EMAIL_SUFFIXES = ["@candaba.com", "@test.com", "@example.com"];
const TEST_ACCOUNT_PHONES = new Set(["1122334455"]);

// A caregiver is offered to families only after an admin approves them from
// the admin panel. The flag lives on the users doc (adminApproveCaregiver
// writes it there), mirrored on the personnel doc for defense-in-depth.
// There is no third-party KYC step anymore (Didit was removed); verification
// is a human admin decision. Assignment/discovery must not surface unapproved
// accounts - the router gate alone is client-side only.
function isAdminApproved(personnel, user) {
  return personnel?.isApproved === true || user?.isApproved === true;
}

// A caregiver with a scheduled account deletion must never be surfaced or
// assigned: scheduling flips isAvailable off (which the queries already
// filter on), but this predicate is the authoritative in-memory gate for
// paths that don't query on isAvailable (assignRandomCaregiver queries only
// isActive; changeCaregiver queries nothing) and defense-in-depth everywhere
// else. See src/caregiver_deletion.js.
function isPendingDeletion(personnel) {
  return String(personnel?.deletionStatus || "") === "scheduled";
}

function isTestAccountDoc(personnel, user) {
  const id = String(personnel.id || "");
  if (TEST_ACCOUNT_IDS.has(id)) return true;
  const email = String(user?.email || personnel.email || "").trim().toLowerCase();
  if (email === "support.goldencares@gmail.com") return true;
  if (TEST_ACCOUNT_EMAIL_SUFFIXES.some((suffix) => email.endsWith(suffix))) {
    return true;
  }
  const name = String(personnel.name || user?.name || "").trim().toLowerCase();
  if (
    name.includes("test account") ||
    name.includes("google play") ||
    name.includes("dummy account")
  ) {
    return true;
  }
  if (TEST_ACCOUNT_PHONES.has(String(personnel.phone || "").trim())) return true;
  return false;
}

function isEligibleCaregiverDoc(personnel, user, dateStr, weekday, todayIstStr) {
  const isProfileComplete =
    Boolean(String(personnel.name || "").trim()) &&
    Boolean(String(personnel.phone || "").trim()) &&
    Number(personnel.age || 0) > 0 &&
    Boolean(String(personnel.gender || "").trim()) &&
    Array.isArray(personnel.specialties) &&
    personnel.specialties.length > 0 &&
    Boolean(String(personnel.city || "").trim()) &&
    Boolean(String(personnel.state || "").trim());

  if (!personnel.isActive || !personnel.isAvailable || !isProfileComplete) {
    return false;
  }
  if (isPendingDeletion(personnel)) {
    return false;
  }
  if (isTestAccountDoc(personnel, user)) {
    return false;
  }

  // Temporary day-off override (today only)
  const overrideDate =
    typeof personnel.isAvailableOverrideDate === "string"
      ? personnel.isAvailableOverrideDate
      : null;
  if (overrideDate === todayIstStr && dateStr === todayIstStr) {
    return false;
  }

  const unavailableDates = Array.isArray(personnel.unavailableDates)
    ? personnel.unavailableDates
    : [];
  if (unavailableDates.includes(dateStr)) {
    return false;
  }

  const unavailableWeekdays = Array.isArray(personnel.unavailableWeekdays)
    ? personnel.unavailableWeekdays
    : [];
  // Client supports both 0=Sun..6=Sat and 1=Mon..7=Sun encodings.
  const weekdaySun0 = weekday % 7;
  const weekdayMon1 = ((weekday + 6) % 7) + 1;
  if (unavailableWeekdays.includes(weekdaySun0) ||
      unavailableWeekdays.includes(weekdayMon1)) {
    return false;
  }

  return true;
}

// Formats an ALREADY-IST-SHIFTED Date as its YYYY-MM-DD key (UTC fields).
function istDateString(date) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

/**
 * Load pinned locations for caregiver ids from their private subcollection,
 * with fallbacks to root doc coordinates and Tricity city/pincode centroids.
 * Returns Map(id -> {latitude, longitude, formattedAddress, source}).
 */
async function loadCaregiverLocationMap(db, ids, candidateDocs = []) {
  const map = new Map();
  if (!ids || ids.length === 0) {
    return map;
  }

  const docsMap = new Map();
  if (Array.isArray(candidateDocs)) {
    for (const doc of candidateDocs) {
      if (doc && doc.id) docsMap.set(doc.id, doc);
    }
  }

  const refs = ids.map((id) =>
    db.collection("servicePersonnel").doc(id).collection("private").doc("location")
  );
  const snaps = await db.getAll(...refs);
  for (const snap of snaps) {
    if (!snap.exists) continue;
    const data = snap.data() || {};
    const latitude = Number(data.latitude);
    const longitude = Number(data.longitude);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) continue;
    map.set(snap.ref.parent.parent.id, {
      latitude,
      longitude,
      formattedAddress: typeof data.formattedAddress === "string" ? data.formattedAddress : "",
      areaLabel: typeof data.areaLabel === "string" ? data.areaLabel : "",
      source: data.source === "device_pin" ? "device_pin" : "geocoded_approximate",
    });
  }

  for (const id of ids) {
    if (map.has(id)) continue;
    const docData = docsMap.get(id) || {};
    const lat = Number(
      docData.latitude ??
        docData.location?.latitude ??
        docData.serviceLocation?.latitude
    );
    const lng = Number(
      docData.longitude ??
        docData.location?.longitude ??
        docData.serviceLocation?.longitude
    );
    if (Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0) {
      map.set(id, {
        latitude: lat,
        longitude: lng,
        formattedAddress: String(docData.address || docData.city || ""),
        areaLabel: String(docData.area || docData.city || ""),
        source: "geocoded_approximate",
      });
      continue;
    }

    const city = String(docData.city || docData.street || docData.address || "").toLowerCase();
    const pincode = String(docData.pincode || "");
    if (city.includes("chandigarh") || pincode.startsWith("160")) {
      map.set(id, {
        latitude: 30.7333,
        longitude: 76.7794,
        formattedAddress: docData.address || "Sector 17, Chandigarh",
        areaLabel: "Chandigarh",
        source: "geocoded_approximate",
      });
    } else if (
      city.includes("mohali") ||
      city.includes("sas nagar") ||
      pincode.startsWith("140")
    ) {
      map.set(id, {
        latitude: 30.7046,
        longitude: 76.7179,
        formattedAddress: docData.address || "Mohali, Punjab",
        areaLabel: "Mohali",
        source: "geocoded_approximate",
      });
    } else if (city.includes("panchkula") || pincode.startsWith("134")) {
      map.set(id, {
        latitude: 30.6942,
        longitude: 76.8606,
        formattedAddress: docData.address || "Panchkula, Haryana",
        areaLabel: "Panchkula",
        source: "geocoded_approximate",
      });
    }
  }

  return map;
}

/**
 * Count KYC-vetted, in-radius caregivers who are genuinely free for a specific
 * service window. This is the shared truth behind:
 *   - payments.createRazorpayOrder's fulfillment gate (never charge for a slot
 *     nobody can serve), and
 *   - any future server-side assignment checks.
 *
 * Mirrors getSlotAvailability's math exactly: same pool predicates, same
 * cooldown-inclusive overlap rule, same cancelled/noshow/expired exclusions.
 *
 * options: {
 *   dateMs: number      - IST day-window start for the booking's date
 *   startMs: number     - service window start (epoch ms)
 *   endMs: number       - service window end (epoch ms)
 *   latitude, longitude - family's pinned service address
 *   radiusKm: number
 *   excludeBookingId?: string
 * }
 * Returns { totalInRadius, freeCount }.
 */
async function countFreeCaregiversInRadius(db, options) {
  const {
    dateMs,
    startMs,
    endMs,
    latitude,
    longitude,
    radiusKm,
    excludeBookingId = "",
  } = options;

  const windowStart = dateMs;
  const windowEnd = dateMs + 24 * 60 * 60 * 1000;
  const shiftedDay = new Date(dateMs + IST_OFFSET_MS);
  const dateStr = istDateString(shiftedDay);
  const weekday = new Date(`${dateStr}T00:00:00.000Z`).getUTCDay();
  const todayIstStr = istDateString(new Date(Date.now() + IST_OFFSET_MS));

  const personnelSnap = await db
    .collection("servicePersonnel")
    .where("isActive", "==", true)
    .where("isAvailable", "==", true)
    .limit(300)
    .get();

  const ids = personnelSnap.docs.map((doc) => doc.id);
  const userRefs = ids.map((id) => db.collection("users").doc(id));
  const userSnaps = userRefs.length > 0 ? await db.getAll(...userRefs) : [];
  const userMap = new Map();
  for (const snap of userSnaps) {
    if (snap.exists) userMap.set(snap.id, snap.data() || {});
  }

  const eligibleIds = new Set();
  for (const doc of personnelSnap.docs) {
    const personnel = { ...doc.data(), id: doc.id };
    const user = userMap.get(doc.id) || {};
    if (!isAdminApproved(personnel, user)) continue;
    if (!isEligibleCaregiverDoc(personnel, user, dateStr, weekday, todayIstStr)) continue;
    eligibleIds.add(doc.id);
  }

  const candidateDocs = personnelSnap.docs.map((doc) => {
    const p = doc.data() || {};
    const u = userMap.get(doc.id) || {};
    return { ...p, ...u, id: doc.id };
  });
  const locMap = await loadCaregiverLocationMap(db, [...eligibleIds], candidateDocs);
  const inRadiusIds = new Set();
  for (const id of eligibleIds) {
    const loc = locMap.get(id);
    if (!loc) continue;
    if (haversineKm(latitude, longitude, loc.latitude, loc.longitude) <= radiusKm) {
      inRadiusIds.add(id);
    }
  }

  const bookingsSnap = await db
    .collection("bookings")
    .where("date", ">=", new Date(windowStart))
    .where("date", "<", new Date(windowEnd))
    .select("status", "startTime", "endTime", "servicePersonnelId", "caregiverId")
    .get();

  const busy = new Set();
  let unassignedOverlapping = 0;
  const effectiveEnd = endMs + SLOT_COOLDOWN_MS;
  for (const d of bookingsSnap.docs) {
    if (excludeBookingId && d.id === excludeBookingId) continue;
    const data = d.data() || {};
    const status = String(data.status || "").toLowerCase();
    if (status === "cancelled" || status === "caregiver_noshow" || status === "expired") {
      continue;
    }
    const bStartTs = data.startTime;
    const bEndTs = data.endTime;
    if (!bStartTs || !bEndTs) continue;
    const bStart = bStartTs.toDate ? bStartTs.toDate().getTime() : Number(bStartTs);
    const bEnd = bEndTs.toDate ? bEndTs.toDate().getTime() : Number(bEndTs);
    if (!Number.isFinite(bStart) || !Number.isFinite(bEnd)) continue;

    if (startMs < bEnd + SLOT_COOLDOWN_MS && effectiveEnd > bStart) {
      const caregiverId = String(data.servicePersonnelId || data.caregiverId || "");
      if (caregiverId && inRadiusIds.has(caregiverId)) {
        busy.add(caregiverId);
      } else if (!caregiverId) {
        unassignedOverlapping += 1;
      }
    }
  }

  const totalInRadius = inRadiusIds.size;
  const freeCount = Math.max(
    0,
    Math.min(totalInRadius - busy.size - unassignedOverlapping, totalInRadius)
  );
  return { totalInRadius, freeCount };
}

module.exports = {
  K_DAY_SLOTS,
  SLOT_COOLDOWN_MS,
  IST_OFFSET_MS,
  isAdminApproved,
  isTestAccountDoc,
  isPendingDeletion,
  isEligibleCaregiverDoc,
  istDateString,
  loadCaregiverLocationMap,
  countFreeCaregiversInRadius,
};
