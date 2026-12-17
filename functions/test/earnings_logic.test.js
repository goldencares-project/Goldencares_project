const test = require("node:test");
const assert = require("node:assert/strict");

const {
    DEFAULT_PAYOUT_CONFIG,
    DEFAULT_PLATFORM_FEE_PERCENT,
    DEFAULT_TDS_PERCENT,
    DEFAULT_TDS_PERCENT_NO_PAN,
    DEFAULT_TAX_CONFIG,
    resolveFeePercent,
    resolveTdsPercent,
    getFinancialYear,
    resolveEffectiveTdsPercent,
    computeBookingSplit,
    resolveAvailableAt,
    selectEarningsForPayout,
} = require("../lib/earnings_logic");

test("resolveFeePercent handles valid values and fallbacks", () => {
    assert.equal(resolveFeePercent(0), 0);
    assert.equal(resolveFeePercent(50), 50);
    assert.equal(resolveFeePercent(12.5), 12.5);
    assert.equal(resolveFeePercent("12.5"), 12.5);

    assert.equal(resolveFeePercent(-1), DEFAULT_PLATFORM_FEE_PERCENT);
    assert.equal(resolveFeePercent(50.01), DEFAULT_PLATFORM_FEE_PERCENT);
    assert.equal(resolveFeePercent(null), DEFAULT_PLATFORM_FEE_PERCENT);
    assert.equal(resolveFeePercent(undefined), DEFAULT_PLATFORM_FEE_PERCENT);
    assert.equal(resolveFeePercent(""), DEFAULT_PLATFORM_FEE_PERCENT);
    assert.equal(resolveFeePercent("abc"), DEFAULT_PLATFORM_FEE_PERCENT);
    assert.equal(resolveFeePercent(NaN), DEFAULT_PLATFORM_FEE_PERCENT);
    assert.equal(resolveFeePercent(Infinity), DEFAULT_PLATFORM_FEE_PERCENT);
});

test("computeBookingSplit calculates fee and net paise accurately", () => {
    // feePercent 0
    const zeroFee = computeBookingSplit({ grossPaise: 10000, feePercent: 0 });
    assert.equal(zeroFee.feePaise, 0);
    assert.equal(zeroFee.netPaise, 10000);
    assert.equal(zeroFee.feePaise + zeroFee.netPaise, zeroFee.grossPaise);

    // feePercent 50 on odd gross
    const oddGross = computeBookingSplit({ grossPaise: 999, feePercent: 50 });
    assert.equal(oddGross.feePaise, 500);
    assert.equal(oddGross.netPaise, 499);
    assert.equal(oddGross.feePaise + oddGross.netPaise, oddGross.grossPaise);

    // grossPaise 0 => both 0
    const zeroGross = computeBookingSplit({ grossPaise: 0, feePercent: 2 });
    assert.equal(zeroGross.feePaise, 0);
    assert.equal(zeroGross.netPaise, 0);

    // Specific rounding case
    const roundingCase = computeBookingSplit({ grossPaise: 99999, feePercent: 12.5 });
    assert.equal(roundingCase.feePaise + roundingCase.netPaise, roundingCase.grossPaise);
});

test("computeBookingSplit maintains fee + net === gross invariant across ranges", () => {
    const feePercents = [0, 2, 7.5, 12.5, 33.33, 50];
    const testGrossValues = [0, 1, 2, 3, 99, 100, 999, 1000, 12345, 99999, 100000, 1234567];

    for (const gross of testGrossValues) {
        for (const percent of feePercents) {
            const split = computeBookingSplit({ grossPaise: gross, feePercent: percent });
            assert.equal(
                split.feePaise + split.netPaise,
                split.grossPaise,
                `Invariant failed for gross ${gross} and fee ${percent}%`
            );
            assert.equal(Number.isInteger(split.feePaise), true);
            assert.equal(Number.isInteger(split.netPaise), true);
        }
    }
});

test("computeBookingSplit throws on invalid grossPaise", () => {
    assert.throws(() => computeBookingSplit({ grossPaise: -1 }), /grossPaise/);
    assert.throws(() => computeBookingSplit({ grossPaise: 100.5 }), /grossPaise/);
    assert.throws(() => computeBookingSplit({ grossPaise: NaN }), /grossPaise/);
    assert.throws(() => computeBookingSplit({ grossPaise: "100" }), /grossPaise/);
    assert.throws(() => computeBookingSplit({ grossPaise: null }), /grossPaise/);
    assert.throws(() => computeBookingSplit({ grossPaise: undefined }), /grossPaise/);
});

test("resolveAvailableAt calculates availability timestamp", () => {
    const epochMs = 1700000000000;
    const msInDay = 24 * 60 * 60 * 1000;

    // Known epoch + 5 days
    assert.equal(resolveAvailableAt(epochMs, 5), epochMs + 5 * msInDay);

    // Default holdback (5 days)
    assert.equal(resolveAvailableAt(epochMs), epochMs + 5 * msInDay);

    // Accepts Date object
    const date = new Date(epochMs);
    assert.equal(resolveAvailableAt(date, 5), epochMs + 5 * msInDay);

    // Fractional days
    assert.equal(resolveAvailableAt(epochMs, 1.5), epochMs + 1.5 * msInDay);

    // Fallback on negative or non-finite holdback
    assert.equal(resolveAvailableAt(epochMs, -1), epochMs + 5 * msInDay);
    assert.equal(resolveAvailableAt(epochMs, "invalid"), epochMs + 5 * msInDay);
    assert.equal(resolveAvailableAt(epochMs, NaN), epochMs + 5 * msInDay);

    // Throws on bad date and non-date/non-number
    assert.throws(() => resolveAvailableAt(new Date("invalid")), /completedAtMs/);
    assert.throws(() => resolveAvailableAt("1700000000000"), /completedAtMs/);
    assert.throws(() => resolveAvailableAt(null), /completedAtMs/);
    assert.throws(() => resolveAvailableAt(undefined), /completedAtMs/);
});

test("selectEarningsForPayout filters, sorts, and evaluates payout eligibility", () => {
    const sampleEarnings = [
        { id: "e1", netPaise: 20000, status: "available", availableAt: 2000 },
        { id: "e2", netPaise: 30000, status: "available", availableAt: 1000 },
        { id: "e3", netPaise: 15000, status: "held", availableAt: 500 },
        { id: "e4", netPaise: 0, status: "available", availableAt: 3000 },
        { id: "e5", netPaise: -500, status: "available", availableAt: 3000 },
        { id: "e6", netPaise: 100.5, status: "available", availableAt: 3000 },
        { id: "e7", netPaise: "5000", status: "available", availableAt: 3000 },
        { id: "e8", netPaise: 10000, status: "available" },
    ];

    const result = selectEarningsForPayout(sampleEarnings, 50000);

    assert.equal(result.selected.length, 3);
    assert.equal(result.selected[0].id, "e2");
    assert.equal(result.selected[1].id, "e1");
    assert.equal(result.selected[2].id, "e8");

    assert.equal(result.totalPaise, 60000);
    assert.equal(result.eligible, true);
    assert.equal(result.reason, null);

    // Exactly at minimum
    const exactMin = selectEarningsForPayout(
        [{ id: "e1", netPaise: 50000, status: "available", availableAt: 1000 }],
        50000
    );
    assert.equal(exactMin.eligible, true);
    assert.equal(exactMin.reason, null);

    // Below minimum
    const belowMin = selectEarningsForPayout(
        [{ id: "e1", netPaise: 20000, status: "available", availableAt: 1000 }],
        50000
    );
    assert.equal(belowMin.eligible, false);
    assert.equal(belowMin.totalPaise, 20000);
    assert.equal(belowMin.selected.length, 1);
    assert.equal(belowMin.reason, "below_minimum");

    // No available earnings (empty array)
    const emptyResult = selectEarningsForPayout([], 50000);
    assert.equal(emptyResult.eligible, false);
    assert.equal(emptyResult.totalPaise, 0);
    assert.equal(emptyResult.selected.length, 0);
    assert.equal(emptyResult.reason, "no_available_earnings");

    // No available earnings (non-array input)
    const nonArrayResult = selectEarningsForPayout(null, 50000);
    assert.equal(nonArrayResult.eligible, false);
    assert.equal(nonArrayResult.totalPaise, 0);
    assert.equal(nonArrayResult.selected.length, 0);
    assert.equal(nonArrayResult.reason, "no_available_earnings");
});

test("resolveTdsPercent handles valid values and fallbacks", () => {
    assert.equal(resolveTdsPercent(0), 0);
    assert.equal(resolveTdsPercent(50), 50);
    assert.equal(resolveTdsPercent(0.1), 0.1);
    assert.equal(resolveTdsPercent("0.1"), 0.1);

    assert.equal(resolveTdsPercent(-1), DEFAULT_TDS_PERCENT);
    assert.equal(resolveTdsPercent(50.01), DEFAULT_TDS_PERCENT);
    assert.equal(resolveTdsPercent(null), DEFAULT_TDS_PERCENT);
    assert.equal(resolveTdsPercent(undefined), DEFAULT_TDS_PERCENT);
    assert.equal(resolveTdsPercent(""), DEFAULT_TDS_PERCENT);
    assert.equal(resolveTdsPercent("abc"), DEFAULT_TDS_PERCENT);
    assert.equal(resolveTdsPercent(NaN), DEFAULT_TDS_PERCENT);
    assert.equal(resolveTdsPercent(Infinity), DEFAULT_TDS_PERCENT);

    // Custom fallback
    assert.equal(resolveTdsPercent(undefined, 0), 0);
    assert.equal(resolveTdsPercent(-1, 5), 5);
});

test("computeBookingSplit handles TDS withholding scenarios", () => {
    // Omitted tdsPercent => tdsPaise === 0 and netPaise === grossPaise - feePaise (backward compat)
    const omittedTds = computeBookingSplit({ grossPaise: 100000, feePercent: 15 });
    assert.equal(omittedTds.tdsPercent, 0);
    assert.equal(omittedTds.tdsPaise, 0);
    assert.equal(omittedTds.feePaise, 15000);
    assert.equal(omittedTds.netPaise, 85000);
    assert.equal(omittedTds.netPaise, omittedTds.grossPaise - omittedTds.feePaise);

    // Explicit tdsPercent 0 => tdsPaise 0
    const explicitZeroTds = computeBookingSplit({ grossPaise: 100000, feePercent: 15, tdsPercent: 0 });
    assert.equal(explicitZeroTds.tdsPercent, 0);
    assert.equal(explicitZeroTds.tdsPaise, 0);
    assert.equal(explicitZeroTds.netPaise, 85000);

    // Realistic case: gross 100000 (Rs 1000), fee 15%, tds 0.1% => fee 15000, tds 100, net 84900
    const realistic = computeBookingSplit({ grossPaise: 100000, feePercent: 15, tdsPercent: 0.1 });
    assert.equal(realistic.feePaise, 15000);
    assert.equal(realistic.tdsPaise, 100);
    assert.equal(realistic.netPaise, 84900);
    assert.equal(realistic.feePaise + realistic.tdsPaise + realistic.netPaise, realistic.grossPaise);

    // TDS is computed on gross, not post-fee
    const grossTds = computeBookingSplit({ grossPaise: 100000, feePercent: 15, tdsPercent: 1 });
    assert.equal(grossTds.tdsPaise, 1000);
    assert.notEqual(grossTds.tdsPaise, 850);
    assert.equal(grossTds.netPaise, 84000);

    // No-PAN rate: DEFAULT_TDS_PERCENT_NO_PAN (5) on realistic gross
    const noPan = computeBookingSplit({
        grossPaise: 100000,
        feePercent: 15,
        tdsPercent: DEFAULT_TDS_PERCENT_NO_PAN,
    });
    assert.equal(noPan.tdsPercent, 5);
    assert.equal(noPan.feePaise, 15000);
    assert.equal(noPan.tdsPaise, 5000);
    assert.equal(noPan.netPaise, 80000);
    assert.equal(noPan.feePaise + noPan.tdsPaise + noPan.netPaise, noPan.grossPaise);
});

test("computeBookingSplit maintains feePaise + tdsPaise + netPaise === grossPaise invariant across ranges", () => {
    const feePercents = [0, 2, 12.5, 33.33, 50];
    const tdsPercents = [0, 0.1, 1, 5];
    const testGrossValues = [0, 1, 2, 3, 99, 100, 999, 1000, 12345, 99999, 100000, 1234567];

    for (const gross of testGrossValues) {
        for (const fee of feePercents) {
            for (const tds of tdsPercents) {
                const split = computeBookingSplit({
                    grossPaise: gross,
                    feePercent: fee,
                    tdsPercent: tds,
                });

                assert.equal(
                    split.feePaise + split.tdsPaise + split.netPaise,
                    split.grossPaise,
                    `Invariant failed for gross ${gross}, fee ${fee}%, tds ${tds}%`
                );
                assert.equal(Number.isInteger(split.feePaise), true, `feePaise not integer for gross ${gross}`);
                assert.equal(Number.isInteger(split.tdsPaise), true, `tdsPaise not integer for gross ${gross}`);
                assert.equal(Number.isInteger(split.netPaise), true, `netPaise not integer for gross ${gross}`);
                assert.ok(split.netPaise >= 0, `netPaise negative for gross ${gross}, fee ${fee}%, tds ${tds}%`);
            }
        }
    }
});

test("computeBookingSplit clamps netPaise at 0 and reduces tdsPaise when deductions exceed gross", () => {
    const oddGrossSplit = computeBookingSplit({ grossPaise: 999, feePercent: 50, tdsPercent: 50 });
    assert.equal(oddGrossSplit.feePaise, 500);
    assert.equal(oddGrossSplit.tdsPaise, 499);
    assert.equal(oddGrossSplit.netPaise, 0);
    assert.equal(
        oddGrossSplit.feePaise + oddGrossSplit.tdsPaise + oddGrossSplit.netPaise,
        oddGrossSplit.grossPaise
    );
    assert.ok(oddGrossSplit.netPaise >= 0);
    assert.equal(Number.isInteger(oddGrossSplit.feePaise), true);
    assert.equal(Number.isInteger(oddGrossSplit.tdsPaise), true);
    assert.equal(Number.isInteger(oddGrossSplit.netPaise), true);
});

test("computeBookingSplit throws on an invalid tdsPercent instead of silently withholding 0%", () => {
    // Omitted or explicitly empty => no withholding, no throw (backward compatible).
    assert.equal(computeBookingSplit({ grossPaise: 100000, feePercent: 15 }).tdsPaise, 0);
    assert.equal(
        computeBookingSplit({ grossPaise: 100000, feePercent: 15, tdsPercent: null }).tdsPaise,
        0
    );
    assert.equal(
        computeBookingSplit({ grossPaise: 100000, feePercent: 15, tdsPercent: 0 }).tdsPaise,
        0
    );

    // Present but invalid => must throw. Coercing these to 0% would silently stop
    // statutory withholding, which is the dangerous direction to fail in.
    for (const bad of [60, -1, "abc", NaN, Infinity, true]) {
        assert.throws(
            () => computeBookingSplit({ grossPaise: 100000, feePercent: 15, tdsPercent: bad }),
            /tdsPercent must be a number between 0 and 50/,
            `expected throw for tdsPercent=${String(bad)}`
        );
    }

    // Valid numeric strings still work.
    assert.equal(
        computeBookingSplit({ grossPaise: 100000, feePercent: 15, tdsPercent: "0.1" }).tdsPaise,
        100
    );
});

test("DEFAULT_TAX_CONFIG exports correct default values and freeze state", () => {
    assert.equal(DEFAULT_TAX_CONFIG.tdsEnabled, true);
    assert.equal(DEFAULT_TAX_CONFIG.tdsPercent, DEFAULT_TDS_PERCENT);
    assert.equal(DEFAULT_TAX_CONFIG.tdsPercentNoPan, DEFAULT_TDS_PERCENT_NO_PAN);
    assert.equal(DEFAULT_TAX_CONFIG.annualExemptionPaise, 50000000);
    assert.ok(Object.isFrozen(DEFAULT_TAX_CONFIG));
});

test("getFinancialYear formats Indian financial year correctly", () => {
    assert.equal(getFinancialYear(new Date(2026, 6, 24)), "2026-27");
    assert.equal(getFinancialYear(new Date(2026, 1, 15)), "2025-26");
    assert.equal(getFinancialYear(new Date(2026, 2, 31)), "2025-26");
    assert.equal(getFinancialYear(new Date(2026, 3, 1)), "2026-27");

    // Accepts epoch ms
    const epochMs = new Date(2026, 6, 24).getTime();
    assert.equal(getFinancialYear(epochMs), "2026-27");

    // Throws on a bad date
    assert.throws(() => getFinancialYear(new Date("invalid")), /date/);
    assert.throws(() => getFinancialYear(NaN), /date/);

    // Throws on a non-date
    assert.throws(() => getFinancialYear("2026-07-24"), /date/);
    assert.throws(() => getFinancialYear(null), /date/);
    assert.throws(() => getFinancialYear(undefined), /date/);
    assert.throws(() => getFinancialYear({}), /date/);
});

test("resolveEffectiveTdsPercent resolves TDS rate based on annual threshold and PAN status", () => {
    // Under threshold (cumulative 0, gross 10000000 i.e. Rs 1,00,000) => 0
    assert.equal(
        resolveEffectiveTdsPercent({ cumulativeGrossPaise: 0, grossPaise: 10000000 }),
        0
    );

    // Exactly AT the threshold (cumulative 49999000 + gross 1000 === 50000000) => 0 (inclusive-exempt)
    assert.equal(
        resolveEffectiveTdsPercent({ cumulativeGrossPaise: 49999000, grossPaise: 1000 }),
        0
    );

    // One paisa OVER the threshold with hasPan true => tdsPercent (0.1 by default)
    assert.equal(
        resolveEffectiveTdsPercent({ cumulativeGrossPaise: 49999000, grossPaise: 1001, hasPan: true }),
        0.1
    );

    // Over threshold with hasPan false/undefined => tdsPercentNoPan (5 by default)
    assert.equal(
        resolveEffectiveTdsPercent({ cumulativeGrossPaise: 49999000, grossPaise: 1001, hasPan: false }),
        5
    );
    assert.equal(
        resolveEffectiveTdsPercent({ cumulativeGrossPaise: 49999000, grossPaise: 1001 }),
        5
    );
    assert.equal(
        resolveEffectiveTdsPercent({ cumulativeGrossPaise: 49999000, grossPaise: 1001, hasPan: null }),
        5
    );

    // tdsEnabled false => 0 even when far over threshold
    assert.equal(
        resolveEffectiveTdsPercent({
            cumulativeGrossPaise: 100000000,
            grossPaise: 50000000,
            hasPan: true,
            config: { tdsEnabled: false },
        }),
        0
    );

    // Custom admin config (e.g. annualExemptionPaise 200000000 for Rs 20,00,000, tdsPercent 1) is honoured
    const customConfig = { annualExemptionPaise: 200000000, tdsPercent: 1, tdsPercentNoPan: 10 };
    assert.equal(
        resolveEffectiveTdsPercent({ cumulativeGrossPaise: 150000000, grossPaise: 40000000, hasPan: true, config: customConfig }),
        0
    );
    assert.equal(
        resolveEffectiveTdsPercent({ cumulativeGrossPaise: 150000000, grossPaise: 50000001, hasPan: true, config: customConfig }),
        1
    );
    assert.equal(
        resolveEffectiveTdsPercent({ cumulativeGrossPaise: 150000000, grossPaise: 50000001, hasPan: false, config: customConfig }),
        10
    );

    // Invalid annualExemptionPaise falls back to the default
    assert.equal(
        resolveEffectiveTdsPercent({
            cumulativeGrossPaise: 49999000,
            grossPaise: 1001,
            hasPan: true,
            config: { annualExemptionPaise: -1 },
        }),
        0.1
    );
    assert.equal(
        resolveEffectiveTdsPercent({
            cumulativeGrossPaise: 49999000,
            grossPaise: 1000,
            config: { annualExemptionPaise: "invalid" },
        }),
        0
    );

    // Throws on negative or non-integer cumulativeGrossPaise / grossPaise
    assert.throws(() => resolveEffectiveTdsPercent({ cumulativeGrossPaise: -1, grossPaise: 100 }), /cumulativeGrossPaise/);
    assert.throws(() => resolveEffectiveTdsPercent({ cumulativeGrossPaise: 10.5, grossPaise: 100 }), /cumulativeGrossPaise/);
    assert.throws(() => resolveEffectiveTdsPercent({ cumulativeGrossPaise: "100", grossPaise: 100 }), /cumulativeGrossPaise/);
    assert.throws(() => resolveEffectiveTdsPercent({ cumulativeGrossPaise: 0, grossPaise: -100 }), /grossPaise/);
    assert.throws(() => resolveEffectiveTdsPercent({ cumulativeGrossPaise: 0, grossPaise: 100.5 }), /grossPaise/);
    assert.throws(() => resolveEffectiveTdsPercent({ cumulativeGrossPaise: 0, grossPaise: "100" }), /grossPaise/);
});

test("integration: resolveEffectiveTdsPercent + computeBookingSplit maintains fee + tds + net === gross invariant", () => {
    const testCases = [
        { cumulative: 0, gross: 100000, hasPan: true },
        { cumulative: 49999000, gross: 1000, hasPan: true },
        { cumulative: 49999000, gross: 1001, hasPan: true },
        { cumulative: 49999000, gross: 1001, hasPan: false },
        { cumulative: 60000000, gross: 250000, hasPan: true, config: { tdsPercent: 1.5 } },
        { cumulative: 60000000, gross: 250000, hasPan: false, config: { tdsPercentNoPan: 20 } },
        { cumulative: 60000000, gross: 250000, hasPan: true, config: { tdsEnabled: false } },
    ];

    for (const tc of testCases) {
        const effectiveTdsPercent = resolveEffectiveTdsPercent({
            cumulativeGrossPaise: tc.cumulative,
            grossPaise: tc.gross,
            hasPan: tc.hasPan,
            config: tc.config,
        });

        const split = computeBookingSplit({
            grossPaise: tc.gross,
            feePercent: 15,
            tdsPercent: effectiveTdsPercent,
        });

        assert.equal(
            split.feePaise + split.tdsPaise + split.netPaise,
            split.grossPaise,
            `Invariant feePaise + tdsPaise + netPaise === grossPaise failed for gross ${tc.gross}`
        );
        assert.ok(split.netPaise >= 0);
    }
});

test("getFinancialYear resolves the FY boundary in IST regardless of host timezone", () => {
    // The Indian FY boundary (1 April) is defined in IST (UTC+5:30), but Cloud
    // Functions run in UTC. These instants straddle midnight IST on 1 April 2026.

    // 2026-03-31T20:30:00Z === 2026-04-01 02:00 IST -> new FY.
    assert.equal(getFinancialYear(new Date("2026-03-31T20:30:00Z")), "2026-27");

    // 2026-03-31T18:29:59Z === 2026-03-31 23:59:59 IST -> still the old FY.
    assert.equal(getFinancialYear(new Date("2026-03-31T18:29:59Z")), "2025-26");

    // 2026-03-31T18:30:00Z === 2026-04-01 00:00:00 IST -> exactly the boundary.
    assert.equal(getFinancialYear(new Date("2026-03-31T18:30:00Z")), "2026-27");

    // Same checks one year earlier, and across the Jan-Mar tail of an FY.
    assert.equal(getFinancialYear(new Date("2025-03-31T18:29:59Z")), "2024-25");
    assert.equal(getFinancialYear(new Date("2025-03-31T18:30:00Z")), "2025-26");

    // Epoch-ms input must behave identically to the Date input.
    assert.equal(
        getFinancialYear(new Date("2026-03-31T20:30:00Z").getTime()),
        "2026-27"
    );
});
