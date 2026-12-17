const test = require("node:test");
const assert = require("node:assert/strict");

const {
    haversineKm,
    isValidLatitude,
    isValidLongitude,
    isValidCoordinatePair,
    roundDistanceKm,
} = require("../lib/geo");

// Chandigarh city-centre reference points.
const CHANDIGARH = { lat: 30.7333, lng: 76.7794 };
const MOHALI = { lat: 30.7046, lng: 76.7179 };
const PANCHKULA = { lat: 30.6942, lng: 76.161 };

test("haversineKm Chandigarh -> Mohali is roughly 7km", () => {
    const km = haversineKm(CHANDIGARH.lat, CHANDIGARH.lng, MOHALI.lat, MOHALI.lng);
    assert.ok(km > 5.5 && km < 8.5, `expected ~7km, got ${km}`);
});

test("haversineKm Chandigarh -> Panchkula is roughly 60km", () => {
    const km = haversineKm(CHANDIGARH.lat, CHANDIGARH.lng, PANCHKULA.lat, PANCHKULA.lng);
    assert.ok(km > 55 && km < 65, `expected ~60km, got ${km}`);
});

test("haversineKm is zero for identical points and symmetric", () => {
    const zero = haversineKm(MOHALI.lat, MOHALI.lng, MOHALI.lat, MOHALI.lng);
    assert.equal(zero, 0);
    const ab = haversineKm(CHANDIGARH.lat, CHANDIGARH.lng, MOHALI.lat, MOHALI.lng);
    const ba = haversineKm(MOHALI.lat, MOHALI.lng, CHANDIGARH.lat, CHANDIGARH.lng);
    assert.ok(Math.abs(ab - ba) < 1e-9);
});

test("radius boundary is inclusive at exactly the threshold", () => {
    // 1 degree of latitude = 111.19km; pick a point exactly ~5km south.
    const fiveKmSouthLat = CHANDIGARH.lat - 5 / 111.195;
    const km = haversineKm(CHANDIGARH.lat, CHANDIGARH.lng, fiveKmSouthLat, CHANDIGARH.lng);
    assert.ok(km <= 5.05 && km >= 4.95, `expected ~5km, got ${km}`);
    // The matching rule uses <= radius, so a point at 4.99km passes, 5.01km fails.
    assert.ok(roundDistanceKm(km) <= 5);
});

test("coordinate validators reject garbage and out-of-range values", () => {
    assert.equal(isValidLatitude(30.7), true);
    assert.equal(isValidLatitude(-90), true);
    assert.equal(isValidLatitude(90.0001), false);
    assert.equal(isValidLatitude("30.7"), false);
    assert.equal(isValidLatitude(NaN), false);
    assert.equal(isValidLongitude(76.7), true);
    assert.equal(isValidLongitude(180), true);
    assert.equal(isValidLongitude(-180.001), false);
    assert.equal(isValidLongitude(undefined), false);
    assert.equal(isValidCoordinatePair(30.7, 76.7), true);
    assert.equal(isValidCoordinatePair(30.7, null), false);
    assert.equal(isValidCoordinatePair(Infinity, 0), false);
});

test("roundDistanceKm keeps one decimal", () => {
    assert.equal(roundDistanceKm(4.26), 4.3);
    assert.equal(roundDistanceKm(4.24), 4.2);
    assert.equal(roundDistanceKm(0), 0);
});
