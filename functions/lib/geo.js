/**
 * Pure geospatial helpers shared by cloud functions.
 *
 * Kept free of any Firebase imports so functions/test/*.test.js can exercise
 * the math directly (same pattern as lib/refund_logic.js / lib/earnings_logic.js).
 */

const EARTH_RADIUS_KM = 6371.0088;

/**
 * Great-circle distance between two WGS84 points in kilometres (haversine).
 * Accuracy within ~0.5% of true distance - far tighter than the radius
 * thresholds this service matches on.
 */
function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return EARTH_RADIUS_KM * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** Strict coordinate validation - rejects NaN, strings, out-of-range values. */
function isValidLatitude(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= -90 && value <= 90;
}

function isValidLongitude(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= -180 && value <= 180;
}

/** Both coordinates valid? Used to gate optional radius filtering. */
function isValidCoordinatePair(latitude, longitude) {
  return isValidLatitude(latitude) && isValidLongitude(longitude);
}

/** One-decimal precision is ~11m at these latitudes - plenty for UI badges. */
function roundDistanceKm(km) {
  return Math.round(km * 10) / 10;
}

module.exports = {
  EARTH_RADIUS_KM,
  haversineKm,
  isValidLatitude,
  isValidLongitude,
  isValidCoordinatePair,
  roundDistanceKm,
};
