const DEFAULT_PAYOUT_CONFIG = Object.freeze({
    holdbackDays: 5,
    minRedeemPaise: 50000,
    payoutsEnabled: true,
});

const DEFAULT_PLATFORM_FEE_PERCENT = 2;

// Section 194-O statutory TDS rate as of 2024-10-01 (reduced from 1.0%).
// Expected to be overridden from config.
const DEFAULT_TDS_PERCENT = 0.1;

// Section 206AA higher withholding when no PAN is on file.
const DEFAULT_TDS_PERCENT_NO_PAN = 5;

// Default tax configuration for Section 194-O TDS withholding.
// 50000000 paise = Rs 5,00,000, the statutory 194-O threshold; it is admin-overridable.
// Note: The Rs 20,00,000 figure often cited is the GST registration threshold, which is under a different law.
const DEFAULT_TAX_CONFIG = Object.freeze({
    tdsEnabled: true,
    tdsPercent: DEFAULT_TDS_PERCENT,
    tdsPercentNoPan: DEFAULT_TDS_PERCENT_NO_PAN,
    annualExemptionPaise: 50000000,
});

function resolveFeePercent(value, fallback = DEFAULT_PLATFORM_FEE_PERCENT) {
    if (value === null || value === undefined || value === "") {
        return fallback;
    }
    if (typeof value === "string" && value.trim() === "") {
        return fallback;
    }
    if (typeof value === "boolean") {
        return fallback;
    }
    const num = Number(value);
    if (!Number.isFinite(num) || num < 0 || num > 50) {
        return fallback;
    }
    return num;
}

function resolveTdsPercent(value, fallback = DEFAULT_TDS_PERCENT) {
    return resolveFeePercent(value, fallback);
}

// IST is UTC+5:30. Indian financial-year boundaries are defined in IST.
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

function getFinancialYear(date) {
    let d;
    if (date instanceof Date) {
        d = date;
    } else if (typeof date === "number" && Number.isFinite(date)) {
        d = new Date(date);
    } else {
        throw new Error("date must be a valid Date object or epoch ms number");
    }

    if (!Number.isFinite(d.getTime())) {
        throw new Error("date must be a valid Date object or epoch ms number");
    }

    // The Indian financial year boundary (1 April) is defined in IST (UTC+5:30),
    // but Cloud Functions run in UTC. Reading local-timezone fields would file
    // anything completed between 00:00 and 05:30 IST on 1 April into the PREVIOUS
    // financial year, corrupting the cumulative-gross counter that drives the
    // 194-O exemption threshold. Shift the instant into IST and read UTC fields so
    // the result is correct regardless of the host's timezone.
    const ist = new Date(d.getTime() + IST_OFFSET_MS);
    const year = ist.getUTCFullYear();
    const month = ist.getUTCMonth();
    const startYear = month < 3 ? year - 1 : year;
    const endYearShort = String((startYear + 1) % 100).padStart(2, "0");
    return `${startYear}-${endYearShort}`;
}

function validatePaise(value, paramName) {
    if (value === undefined || value === null) {
        return 0;
    }
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
        throw new Error(`${paramName} must be a non-negative integer`);
    }
    return value;
}

function resolveEffectiveTdsPercent({ cumulativeGrossPaise, grossPaise, hasPan, config } = {}) {
    // a. Normalize config by merging over DEFAULT_TAX_CONFIG (missing keys fall back to defaults).
    const rawConfig = config && typeof config === "object" ? config : {};
    const normalizedConfig = {
        tdsEnabled: rawConfig.tdsEnabled !== undefined ? rawConfig.tdsEnabled : DEFAULT_TAX_CONFIG.tdsEnabled,
        tdsPercent: rawConfig.tdsPercent !== undefined ? rawConfig.tdsPercent : DEFAULT_TAX_CONFIG.tdsPercent,
        tdsPercentNoPan: rawConfig.tdsPercentNoPan !== undefined ? rawConfig.tdsPercentNoPan : DEFAULT_TAX_CONFIG.tdsPercentNoPan,
        annualExemptionPaise: rawConfig.annualExemptionPaise !== undefined ? rawConfig.annualExemptionPaise : DEFAULT_TAX_CONFIG.annualExemptionPaise,
    };

    // b. If config.tdsEnabled is explicitly false -> return 0.
    if (normalizedConfig.tdsEnabled === false) {
        return 0;
    }

    // c. Validate cumulativeGrossPaise and grossPaise are non-negative finite integers (default each to 0 when undefined/null); throw Error on a negative or non-integer number.
    const resolvedCumulative = validatePaise(cumulativeGrossPaise, "cumulativeGrossPaise");
    const resolvedGross = validatePaise(grossPaise, "grossPaise");

    // Validate annualExemptionPaise: if it is not a non-negative finite integer, fall back to DEFAULT_TAX_CONFIG.annualExemptionPaise.
    let exemptionPaise = normalizedConfig.annualExemptionPaise;
    if (typeof exemptionPaise !== "number" || !Number.isInteger(exemptionPaise) || exemptionPaise < 0) {
        exemptionPaise = DEFAULT_TAX_CONFIG.annualExemptionPaise;
    }

    // d. Threshold test: let totalForYear = cumulativeGrossPaise + grossPaise. If totalForYear <= annualExemptionPaise -> return 0 (still within the exemption, no withholding).
    const totalForYear = resolvedCumulative + resolvedGross;
    if (totalForYear <= exemptionPaise) {
        return 0;
    }

    // e. Otherwise, if hasPan is strictly true -> return the resolved tdsPercent; if hasPan is anything else (false/undefined/null) -> return the resolved tdsPercentNoPan.
    if (hasPan === true) {
        return resolveTdsPercent(normalizedConfig.tdsPercent, DEFAULT_TAX_CONFIG.tdsPercent);
    }
    return resolveTdsPercent(normalizedConfig.tdsPercentNoPan, DEFAULT_TAX_CONFIG.tdsPercentNoPan);
}

// Note: computeBookingSplit takes an already-resolved tdsPercent. Use resolveEffectiveTdsPercent to derive tdsPercent based on annual threshold and PAN status before passing it here.
function computeBookingSplit({ grossPaise, feePercent, tdsPercent } = {}) {
    if (typeof grossPaise !== "number" || !Number.isInteger(grossPaise) || grossPaise < 0) {
        throw new Error("grossPaise must be a non-negative integer");
    }

    const resolvedFeePercent = resolveFeePercent(feePercent);

    // TDS is a statutory withholding, so the two failure modes are NOT symmetric:
    //  - Omitted (undefined/null): caller predates TDS or opted out -> 0%, no withholding.
    //    This keeps pre-TDS callers behaving identically with no silent deduction.
    //  - Present but invalid (e.g. 60, -1, "abc"): a config/caller BUG. Throw loudly.
    //    Silently coercing this to 0% would stop withholding tax without anyone noticing
    //    until assessment, so we refuse to guess.
    let resolvedTdsPercent = 0;
    if (tdsPercent !== undefined && tdsPercent !== null && tdsPercent !== "") {
        const candidate = resolveTdsPercent(tdsPercent, NaN);
        if (!Number.isFinite(candidate)) {
            throw new Error(
                `tdsPercent must be a number between 0 and 50, received: ${String(tdsPercent)}`
            );
        }
        resolvedTdsPercent = candidate;
    }

    const feePaise = Math.round((grossPaise * resolvedFeePercent) / 100);
    let tdsPaise = Math.round((grossPaise * resolvedTdsPercent) / 100);
    let netPaise = grossPaise - feePaise - tdsPaise;

    // Edge case: if total deductions exceed grossPaise, clamp netPaise at 0
    // and reduce tdsPaise (never platform fee) so the invariant still holds exactly.
    if (netPaise < 0) {
        netPaise = 0;
        tdsPaise = grossPaise - feePaise;
    }

    return {
        grossPaise,
        feePercent: resolvedFeePercent,
        feePaise,
        tdsPercent: resolvedTdsPercent,
        tdsPaise,
        netPaise,
    };
}

function resolveAvailableAt(completedAtMs, holdbackDays = DEFAULT_PAYOUT_CONFIG.holdbackDays) {
    let ms;
    if (completedAtMs instanceof Date) {
        ms = completedAtMs.getTime();
    } else if (typeof completedAtMs === "number") {
        ms = completedAtMs;
    } else {
        throw new Error("completedAtMs must be a number (epoch ms) or a Date");
    }

    if (!Number.isFinite(ms)) {
        throw new Error("completedAtMs must be a valid finite date or timestamp");
    }

    let days;
    if (
        holdbackDays === null ||
        holdbackDays === undefined ||
        holdbackDays === "" ||
        (typeof holdbackDays === "string" && holdbackDays.trim() === "") ||
        typeof holdbackDays === "boolean"
    ) {
        days = DEFAULT_PAYOUT_CONFIG.holdbackDays;
    } else {
        days = Number(holdbackDays);
        if (!Number.isFinite(days) || days < 0) {
            days = DEFAULT_PAYOUT_CONFIG.holdbackDays;
        }
    }

    return ms + days * 24 * 60 * 60 * 1000;
}

function getAvailableAtMs(item) {
    if (!item) {
        return Infinity;
    }
    if (item.availableAt instanceof Date) {
        const t = item.availableAt.getTime();
        return Number.isFinite(t) ? t : Infinity;
    }
    if (typeof item.availableAt === "number" && Number.isFinite(item.availableAt)) {
        return item.availableAt;
    }
    return Infinity;
}

function selectEarningsForPayout(earnings, minRedeemPaise = DEFAULT_PAYOUT_CONFIG.minRedeemPaise) {
    const list = Array.isArray(earnings) ? earnings : [];

    let minPaise;
    if (
        minRedeemPaise === null ||
        minRedeemPaise === undefined ||
        minRedeemPaise === "" ||
        typeof minRedeemPaise === "boolean"
    ) {
        minPaise = DEFAULT_PAYOUT_CONFIG.minRedeemPaise;
    } else {
        minPaise = Number(minRedeemPaise);
        if (!Number.isFinite(minPaise) || minPaise < 0) {
            minPaise = DEFAULT_PAYOUT_CONFIG.minRedeemPaise;
        }
    }

    const candidates = list.filter((item) => {
        if (!item || typeof item !== "object") {
            return false;
        }
        if (item.status !== "available") {
            return false;
        }
        if (typeof item.netPaise !== "number" || !Number.isInteger(item.netPaise) || item.netPaise <= 0) {
            return false;
        }
        return true;
    });

    candidates.sort((a, b) => {
        const timeA = getAvailableAtMs(a);
        const timeB = getAvailableAtMs(b);
        if (timeA === Infinity && timeB === Infinity) {
            return 0;
        }
        return timeA - timeB;
    });

    const totalPaise = candidates.reduce((sum, item) => sum + item.netPaise, 0);
    const eligible = totalPaise >= minPaise && totalPaise > 0;

    let reason = null;
    if (!eligible) {
        if (candidates.length === 0) {
            reason = "no_available_earnings";
        } else {
            reason = "below_minimum";
        }
    }

    return {
        selected: candidates,
        totalPaise,
        eligible,
        reason,
    };
}

module.exports = {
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
};
