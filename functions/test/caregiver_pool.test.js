const test = require("node:test");
const assert = require("node:assert/strict");

const {
    isAdminApproved,
    isTestAccountDoc,
    isEligibleCaregiverDoc,
    isPendingDeletion,
} = require("../src/caregiver_pool");

const basePersonnel = {
    id: "cg1",
    isActive: true,
    isAvailable: true,
    name: "Asha Devi",
    phone: "+911234567890",
    age: 34,
    gender: "female",
    specialties: ["companion_care"],
    city: "Chandigarh",
    state: "Chandigarh",
};

test("isAdminApproved reads only the admin approval flag (KYC is retired)", () => {
    assert.equal(isAdminApproved({ isApproved: true }, {}), true);
    assert.equal(isAdminApproved({}, { isApproved: true }), true);
    // Deprecated Didit/KYC signals no longer approve anyone on their own.
    assert.equal(isAdminApproved({ verificationStatus: "approved" }, {}), false);
    assert.equal(isAdminApproved({}, { verificationStatus: "approved" }), false);
    assert.equal(isAdminApproved({ kyc: { status: "Approved" } }, {}), false);
    assert.equal(isAdminApproved({ idVerified: true }, {}), false);
    assert.equal(isAdminApproved({}, {}), false);
    assert.equal(isAdminApproved({ isActive: true, isAvailable: true }, {}), false);
});

test("isTestAccountDoc flags known ids, emails, names and phones", () => {
    assert.equal(isTestAccountDoc({ id: "test-vendor-data-123" }, {}), true);
    assert.equal(isTestAccountDoc({ id: "x", email: "a@test.com" }, {}), true);
    assert.equal(isTestAccountDoc({ id: "x", name: "Test Account One" }, {}), true);
    assert.equal(isTestAccountDoc({ id: "x", phone: "1122334455" }, {}), true);
    assert.equal(isTestAccountDoc(basePersonnel, { email: "real@gmail.com" }), false);
});

test("isPendingDeletion excludes scheduled-deletion caregivers from every pool", () => {
    const today = "2026-08-25";
    assert.equal(isPendingDeletion(basePersonnel), false);
    assert.equal(isPendingDeletion({ ...basePersonnel, deletionStatus: "scheduled" }), true);
    assert.equal(isPendingDeletion({ ...basePersonnel, deletionStatus: "deleted" }), false);
    assert.equal(isPendingDeletion({ ...basePersonnel, deletionStatus: null }), false);

    // The eligible-doc predicate inherits the gate, so slot availability and
    // the fulfillment gate are covered by the same rule.
    assert.equal(
        isEligibleCaregiverDoc(
            { ...basePersonnel, deletionStatus: "scheduled" },
            {},
            "2026-08-25",
            2,
            today
        ),
        false
    );
    assert.equal(
        isEligibleCaregiverDoc(basePersonnel, {}, "2026-08-25", 2, today),
        true
    );
});

test("isEligibleCaregiverDoc enforces completeness, availability and time-off", () => {
    const today = "2026-08-25";
    // 2026-08-25 is a Tuesday (weekday 2).
    assert.equal(isEligibleCaregiverDoc(basePersonnel, {}, "2026-08-25", 2, today), true);

    assert.equal(
        isEligibleCaregiverDoc({ ...basePersonnel, isActive: false }, {}, "2026-08-25", 2, today),
        false
    );
    assert.equal(
        isEligibleCaregiverDoc({ ...basePersonnel, isAvailable: false }, {}, "2026-08-25", 2, today),
        false
    );
    assert.equal(
        isEligibleCaregiverDoc({ ...basePersonnel, specialties: [] }, {}, "2026-08-25", 2, today),
        false
    );
    assert.equal(
        isEligibleCaregiverDoc(
            { ...basePersonnel, unavailableDates: ["2026-08-25"] },
            {},
            "2026-08-25",
            2,
            today
        ),
        false
    );
    // Weekday exclusion supports both 0=Sun..6=Sat and 1=Mon..7 encodings.
    // The two encodings coincide on Mon-Sat; they differ ONLY for Sunday
    // (Sun0=0 vs Mon1=7), so exercise both sides of that split.
    assert.equal(
        isEligibleCaregiverDoc(
            { ...basePersonnel, unavailableWeekdays: [2] },
            {},
            "2026-08-25",
            2,
            today
        ),
        false
    );
    assert.equal(
        isEligibleCaregiverDoc(
            { ...basePersonnel, unavailableWeekdays: [9] },
            {},
            "2026-08-25",
            2,
            today
        ),
        true
    );
    // 2026-08-30 is a Sunday: blocked by either encoding.
    assert.equal(
        isEligibleCaregiverDoc(
            { ...basePersonnel, unavailableWeekdays: [0] },
            {},
            "2026-08-30",
            0,
            today
        ),
        false
    );
    assert.equal(
        isEligibleCaregiverDoc(
            { ...basePersonnel, unavailableWeekdays: [7] },
            {},
            "2026-08-30",
            0,
            today
        ),
        false
    );
    assert.equal(
        isEligibleCaregiverDoc(
            { ...basePersonnel, unavailableWeekdays: [1] },
            {},
            "2026-08-30",
            0,
            today
        ),
        true
    );
    // Day-off override only applies to today itself.
    assert.equal(
        isEligibleCaregiverDoc(
            { ...basePersonnel, isAvailableOverrideDate: today },
            {},
            "2026-08-26",
            3,
            today
        ),
        true
    );
    assert.equal(
        isEligibleCaregiverDoc(
            { ...basePersonnel, isAvailableOverrideDate: today },
            {},
            today,
            2,
            today
        ),
        false
    );
});

test("loadCaregiverLocationMap and countFreeCaregiversInRadius resolve properly without reference errors", async () => {
    const { countFreeCaregiversInRadius, loadCaregiverLocationMap } = require("../src/caregiver_pool");
    
    const mockDb = {
        collection: (name) => ({
            where: () => ({
                where: () => ({
                    limit: () => ({
                        get: async () => ({
                            docs: [
                                {
                                    id: "cg1",
                                    data: () => ({
                                        ...basePersonnel,
                                        isApproved: true,
                                        latitude: 30.7333,
                                        longitude: 76.7794,
                                    }),
                                },
                            ],
                        }),
                    }),
                    select: () => ({
                        get: async () => ({ docs: [] }),
                    }),
                }),
            }),
            doc: (id) => ({
                collection: () => ({
                    doc: () => ({}),
                }),
            }),
        }),
        getAll: async (...refs) => refs.map(() => ({
            exists: false,
            data: () => ({}),
        })),
    };

    const result = await countFreeCaregiversInRadius(mockDb, {
        dateMs: Date.now(),
        startMs: Date.now() + 3600000,
        endMs: Date.now() + 7200000,
        latitude: 30.7333,
        longitude: 76.7794,
        radiusKm: 5,
    });

    assert.equal(result.totalInRadius, 1);
    assert.equal(result.freeCount, 1);
});

