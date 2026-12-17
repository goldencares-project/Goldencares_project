const test = require("node:test");
const assert = require("node:assert/strict");

const {
    SCHEMA_VERSION,
    DEFAULT_CONTENT,
    normalizeContent,
    migrateContent,
    defaultContentPayload,
} = require("../lib/cms_schema");

test("normalizeContent(null) returns the full defaults payload", () => {
    const content = normalizeContent(null);
    assert.equal(content.schemaVersion, SCHEMA_VERSION);
    assert.equal(content.hero.title, DEFAULT_CONTENT.hero.title);
    assert.equal(content.valueProps.items.length, DEFAULT_CONTENT.valueProps.items.length);
    assert.equal(content.howItWorks.steps.length, 3);
    assert.equal(content.faq.length, DEFAULT_CONTENT.faq.length);
    assert.equal(content.announcement.enabled, false);
    assert.equal(content.contact.cities, DEFAULT_CONTENT.contact.cities);
});

test("normalizeContent ignores document meta keys", () => {
    const content = normalizeContent({
        currentVersion: 7,
        publishedPayload: "{}",
        updatedAt: new Date(),
        updatedBy: "admin@example.com",
        hero: { title: "Custom" },
    });
    assert.equal(content.currentVersion, undefined);
    assert.equal(content.publishedPayload, undefined);
    assert.equal(content.hero.title, "Custom");
    // Other sections still fall back to defaults.
    assert.equal(content.cta.title, DEFAULT_CONTENT.cta.title);
});

test("normalizeContent clamps strings and lists to schema limits", () => {
    const content = normalizeContent({
        about: { description: "x".repeat(5000) },
        faq: Array.from({ length: 40 }, (_, i) => ({
            question: `Q${i}`,
            answer: `A${i}`,
        })),
        valueProps: {
            items: [
                { title: "Only title given" }, // body missing → default body
                "not an object",               // skipped entirely
                { title: "Second", body: "ok" },
            ],
        },
    });
    assert.equal(content.about.description.length, 2000);
    assert.equal(content.faq.length, 20);
    assert.equal(content.faq[0].question, "Q0");
    assert.equal(content.valueProps.items.length, 2);
    assert.equal(
        content.valueProps.items[0].body,
        DEFAULT_CONTENT.valueProps.items[0].body
    );
});

test("normalizeContent enforces the icon allowlist", () => {
    const content = normalizeContent({
        trustBadges: [
            { icon: "not_an_icon", title: "T", body: "B" },
            { icon: "bolt", title: "T2", body: "B2" },
        ],
    });
    assert.equal(content.trustBadges[0].icon, "verified_user"); // default fallback
    assert.equal(content.trustBadges[1].icon, "bolt");
});

test("normalizeContent coerces the announcement section", () => {
    const content = normalizeContent({
        announcement: {
            enabled: "yes",
            message: "Clinic camp this weekend!",
            activeUntil: "not-a-date",
        },
    });
    assert.equal(content.announcement.enabled, false);
    assert.equal(content.announcement.message, "Clinic camp this weekend!");
    assert.equal(content.announcement.activeUntil, "");

    const valid = normalizeContent({
        announcement: {
            enabled: true,
            message: "Camp",
            activeUntil: "2026-12-31T00:00:00.000Z",
        },
    });
    assert.equal(valid.announcement.enabled, true);
    assert.equal(valid.announcement.activeUntil, "2026-12-31T00:00:00.000Z");
});

test("migrateContent maps v1 flat sections into v2", () => {
    const v1 = {
        home: {
            heroTitle: "Old Hero",
            heroSubtitle: "Old subtitle",
            registerButton: "Register",
            ctaSubtext: "Starting from ₹499",
        },
        services: { sectionTitle: "Old Services", sectionSubtitle: "Sub" },
        about: { title: "Old About", description: "Old description" },
        contact: { email: "old@example.com", phone: "+91 1", address: "Old" },
        registration: { price: "₹1", deadline: "soon", description: "x" },
    };

    const migrated = normalizeContent(migrateContent(v1));
    assert.equal(migrated.hero.title, "Old Hero");
    assert.equal(migrated.hero.subtitle, "Old subtitle");
    assert.equal(migrated.hero.ctaLabel, "Register");
    assert.equal(migrated.services.sectionTitle, "Old Services");
    assert.equal(migrated.contact.email, "old@example.com");
    // registration was never rendered anywhere — no v2 mapping exists.
    assert.equal(migrated.cta.title, DEFAULT_CONTENT.cta.title);
    // Untouched sections come from v2 defaults.
    assert.equal(migrated.faq.length, DEFAULT_CONTENT.faq.length);
});

test("migrateContent passes v2 payloads through unchanged", () => {
    const v2 = { hero: { title: "v2 hero" } };
    assert.deepEqual(migrateContent(v2), v2);
    assert.deepEqual(migrateContent(null), {});
});

test("defaultContentPayload serves version 0 JSON in v2 shape", () => {
    const payload = defaultContentPayload();
    assert.equal(payload.version, 0);
    assert.equal(payload.schemaVersion, SCHEMA_VERSION);
    assert.equal(typeof payload.updatedAt, "string");
    assert.ok(Array.isArray(payload.trustBadges));
});
