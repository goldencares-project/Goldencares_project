/**
 * CMS content schema — single source of truth (schemaVersion 2).
 *
 * Previously the same 14 flat strings were hand-defined in three places
 * (src/cms.js, the admin editor, lib/content/content_model.dart) and the app
 * never rendered any of them. This module defines every section once with its
 * defaults (matching the app's hardcoded copy) and shape; the admin editor and
 * the Flutter model mirror the field names from here.
 *
 * Pure logic: node --testable, no Firestore / firebase-admin imports.
 *
 * Section kinds:
 *   - text sections  : flat string fields with max lengths
 *   - list sections  : bounded arrays of {icon?, title, body}-style items
 *   - announcement   : toggle + message + optional link + ISO expiry
 *   - faq            : bounded array of {question, answer}
 */

const SCHEMA_VERSION = 2;

// Icon names shared with the Flutter allowlist (lib/content/cms_icons.dart) and
// the admin editor dropdown. Anything outside this set falls back to a default.
const ALLOWED_ICONS = [
  "verified_user", "bolt", "volunteer_activism", "chat_bubble", "hearing",
  "directions_walk", "favorite", "edit_calendar", "handshake", "schedule",
  "school", "health_and_safety", "payments", "home", "support_agent", "star",
];

const LIMITS = {
  maxListItems: 12,
  maxFaqItems: 20,
};

const DEFAULT_CONTENT = {
  schemaVersion: SCHEMA_VERSION,
  hero: {
    title: "Care That Feels\nLike Family.",
    subtitle:
      "Experienced, caring companions for seniors who want warm conversation, steady support, and care that can start quickly.",
    ctaLabel: "Book Care Now",
  },
  trustBadges: [
    {
      icon: "verified_user",
      title: "Verified Companions",
      body: "Vetted, background-checked & certified companions dedicated to dignity.",
    },
    {
      icon: "bolt",
      title: "Care Starts in Hours",
      body: "Quick, flexible scheduling matching your family's routine seamlessly.",
    },
    {
      icon: "volunteer_activism",
      title: "Compassionate Support",
      body: "Attentive conversation, safe walks, and caring presence at home.",
    },
  ],
  valueProps: {
    sectionTitle: "What Care Can Mean at Home",
    sectionSubtitle:
      "The right companion makes home feel calmer, less lonely, and more connected.",
    items: [
      {
        icon: "chat_bubble",
        title: "Someone to talk with",
        body: "Engaging stories, daily news, tea-time chats, and cheerful conversation that lifts spirits.",
      },
      {
        icon: "hearing",
        title: "Someone to listen",
        body: "Patient, attentive listening for feelings, treasured memories, and daily reflections.",
      },
      {
        icon: "directions_walk",
        title: "Someone to spend time with",
        body: "Gentle garden walks, board games, crafts, hobbies, and comforting companionship.",
      },
      {
        icon: "favorite",
        title: "Someone who genuinely cares",
        body: "Caring, certified companions dedicated to honoring senior dignity and peace of mind.",
      },
    ],
  },
  howItWorks: {
    sectionTitle: "Three Calm Steps to Get Started",
    sectionSubtitle:
      "No complicated forms. Just a simple path from first question to first visit.",
    steps: [
      {
        title: "You share what matters",
        body: "Tell us what support feels right for your family and when it matters most.",
      },
      {
        title: "We match a companion",
        body: "We connect you with a verified companion who fits your routine and location.",
      },
      {
        title: "Care begins gently",
        body: "The visit starts with warmth, reliability, and the calm of knowing help is nearby.",
      },
    ],
  },
  cta: {
    title: "Ready to Give Your Parents the Best Care?",
    subtitle: "Book background-verified companions in just 2 minutes.",
    buttonLabel: "Get Started Now",
  },
  services: {
    sectionTitle: "Our Services",
    sectionSubtitle:
      "Everything your loved one needs, handled with warmth and care.",
  },
  about: {
    title: "About Golden Cares",
    description:
      "Golden Cares connects families with trained, verified caregivers for companionship, errands, medical visits, and more. We are built on trust, care, and community.",
  },
  contact: {
    email: "info@goldencares.in",
    phone: "+91 9955638062",
    address: "Chandigarh, 160017, India",
    cities: "Chandigarh • Mohali • Panchkula",
  },
  announcement: {
    enabled: false,
    message: "",
    linkLabel: "",
    link: "",
    activeUntil: "",
  },
  faq: [
    {
      question: "Who are the companions?",
      answer:
        "Companions are background-verified, KYC-approved caregivers trained for non-medical support: conversation, walks, errands, and companionship at home or outside.",
    },
    {
      question: "How quickly can care start?",
      answer:
        "Most bookings can start the same day. Pick a slot in the app and a verified companion is matched to your location and routine.",
    },
    {
      question: "How much does it cost?",
      answer:
        "Visits start at ₹499 and you only pay for the time you book. There are no subscriptions and you can cancel before the visit starts.",
    },
    {
      question: "Is my family's data safe?",
      answer:
        "Exact addresses and contact details are only shared with the assigned companion, and every booking is covered by our privacy and refund policies.",
    },
  ],
};

// Per-field max lengths keyed by "section" or "section.item.field".
const MAX_LEN = {
  "hero.title": 160,
  "hero.subtitle": 500,
  "hero.ctaLabel": 60,
  "howItWorks.sectionTitle": 120,
  "howItWorks.sectionSubtitle": 300,
  "howItWorks.steps.title": 120,
  "howItWorks.steps.body": 400,
  "listItem.title": 120,
  "listItem.body": 400,
  "cta.title": 160,
  "cta.subtitle": 300,
  "cta.buttonLabel": 60,
  "services.sectionTitle": 120,
  "services.sectionSubtitle": 300,
  "about.title": 120,
  "about.description": 2000,
  "contact.email": 120,
  "contact.phone": 40,
  "contact.address": 300,
  "contact.cities": 160,
  "announcement.message": 300,
  "announcement.linkLabel": 60,
  "announcement.link": 500,
  "faq.question": 240,
  "faq.answer": 1200,
};

function clampString(value, maxLen) {
  return String(value === null || value === undefined ? "" : value).slice(0, maxLen);
}

function text(value, key, fallback) {
  const max = MAX_LEN[key] || 300;
  const v = typeof value === "string" && value.trim().length > 0 ? value : fallback;
  return clampString(v, max);
}

function icon(value, fallback) {
  const v = String(value || "").trim();
  return ALLOWED_ICONS.includes(v) ? v : (fallback || "star");
}

function bool(value, fallback) {
  return typeof value === "boolean" ? value : fallback;
}

function isoDateOrNull(value) {
  if (typeof value !== "string" || value.trim() === "") return "";
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? "" : new Date(parsed).toISOString();
}

function listItem(item, fallbackItem, kind) {
  const f = fallbackItem || {};
  return {
    icon: icon(item.icon, f.icon),
    // FAQ items use question/answer; other lists use title/body.
    ...(kind === "faq"
      ? {
          question: text(item.question, "faq.question", f.question || ""),
          answer: text(item.answer, "faq.answer", f.answer || ""),
        }
      : {
          title: text(item.title, kind === "steps" ? "howItWorks.steps.title" : "listItem.title", f.title || ""),
          body: text(item.body, kind === "steps" ? "howItWorks.steps.body" : "listItem.body", f.body || ""),
        }),
  };
}

function listItems(rawList, defaults, kind, maxItems) {
  // Section absent entirely → defaults. An explicit (possibly empty) array is
  // admin intent — e.g. clearing the FAQ — so it is honored.
  if (!Array.isArray(rawList)) {
    return listItems(defaults, [], kind, maxItems);
  }
  const out = [];
  for (let i = 0; i < rawList.length && out.length < maxItems; i++) {
    const item = rawList[i];
    if (!item || typeof item !== "object") continue;
    out.push(listItem(item, defaults[i], kind));
  }
  return out;
}

/**
 * Merge any raw payload (draft, version snapshot, v1 doc) onto the defaults
 * and sanitize every field to the schema. Unknown top-level keys (doc meta
 * like currentVersion/publishedPayload/updatedAt) are ignored.
 */
function normalizeContent(raw) {
  const r = raw && typeof raw === "object" ? raw : {};

  return {
    schemaVersion: SCHEMA_VERSION,
    hero: {
      title: text(r.hero && r.hero.title, "hero.title", DEFAULT_CONTENT.hero.title),
      subtitle: text(r.hero && r.hero.subtitle, "hero.subtitle", DEFAULT_CONTENT.hero.subtitle),
      ctaLabel: text(r.hero && r.hero.ctaLabel, "hero.ctaLabel", DEFAULT_CONTENT.hero.ctaLabel),
    },
    trustBadges: listItems(r.trustBadges, DEFAULT_CONTENT.trustBadges, "badges", LIMITS.maxListItems),
    valueProps: {
      sectionTitle: text(r.valueProps && r.valueProps.sectionTitle, "valueProps.sectionTitle", DEFAULT_CONTENT.valueProps.sectionTitle),
      sectionSubtitle: text(r.valueProps && r.valueProps.sectionSubtitle, "valueProps.sectionSubtitle", DEFAULT_CONTENT.valueProps.sectionSubtitle),
      items: listItems(r.valueProps && r.valueProps.items, DEFAULT_CONTENT.valueProps.items, "values", LIMITS.maxListItems),
    },
    howItWorks: {
      sectionTitle: text(r.howItWorks && r.howItWorks.sectionTitle, "howItWorks.sectionTitle", DEFAULT_CONTENT.howItWorks.sectionTitle),
      sectionSubtitle: text(r.howItWorks && r.howItWorks.sectionSubtitle, "howItWorks.sectionSubtitle", DEFAULT_CONTENT.howItWorks.sectionSubtitle),
      steps: listItems(r.howItWorks && r.howItWorks.steps, DEFAULT_CONTENT.howItWorks.steps, "steps", LIMITS.maxListItems),
    },
    cta: {
      title: text(r.cta && r.cta.title, "cta.title", DEFAULT_CONTENT.cta.title),
      subtitle: text(r.cta && r.cta.subtitle, "cta.subtitle", DEFAULT_CONTENT.cta.subtitle),
      buttonLabel: text(r.cta && r.cta.buttonLabel, "cta.buttonLabel", DEFAULT_CONTENT.cta.buttonLabel),
    },
    services: {
      sectionTitle: text(r.services && r.services.sectionTitle, "services.sectionTitle", DEFAULT_CONTENT.services.sectionTitle),
      sectionSubtitle: text(r.services && r.services.sectionSubtitle, "services.sectionSubtitle", DEFAULT_CONTENT.services.sectionSubtitle),
    },
    about: {
      title: text(r.about && r.about.title, "about.title", DEFAULT_CONTENT.about.title),
      description: text(r.about && r.about.description, "about.description", DEFAULT_CONTENT.about.description),
    },
    contact: {
      email: text(r.contact && r.contact.email, "contact.email", DEFAULT_CONTENT.contact.email),
      phone: text(r.contact && r.contact.phone, "contact.phone", DEFAULT_CONTENT.contact.phone),
      address: text(r.contact && r.contact.address, "contact.address", DEFAULT_CONTENT.contact.address),
      cities: text(r.contact && r.contact.cities, "contact.cities", DEFAULT_CONTENT.contact.cities),
    },
    announcement: {
      enabled: bool(r.announcement && r.announcement.enabled, false),
      message: clampString(
        typeof (r.announcement && r.announcement.message) === "string" ? r.announcement.message : "",
        MAX_LEN["announcement.message"]
      ),
      linkLabel: clampString(
        typeof (r.announcement && r.announcement.linkLabel) === "string" ? r.announcement.linkLabel : "",
        MAX_LEN["announcement.linkLabel"]
      ),
      link: clampString(
        typeof (r.announcement && r.announcement.link) === "string" ? r.announcement.link : "",
        MAX_LEN["announcement.link"]
      ),
      activeUntil: isoDateOrNull(r.announcement && r.announcement.activeUntil),
    },
    faq: listItems(r.faq, DEFAULT_CONTENT.faq, "faq", LIMITS.maxFaqItems),
  };
}

/**
 * Schema v1 payloads were 14 flat strings (home/services/about/contact/
 * registration sections) that no client ever rendered. Map the salvageable
 * values into v2 sections; everything else falls back to v2 defaults.
 */
function migrateContent(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const isV1 = !r.hero && (r.home || r.registration);

  if (!isV1) return r;

  return {
    ...r,
    hero: {
      title: r.home && r.home.heroTitle,
      subtitle: r.home && r.home.heroSubtitle,
      ctaLabel: r.home && r.home.registerButton,
    },
    cta: {},
    contact: {
      email: r.contact && r.contact.email,
      phone: r.contact && r.contact.phone,
      address: r.contact && r.contact.address,
    },
    // registration.* was never consumed by any surface — dropped.
  };
}

/** Defaults in served-payload shape (version 0 until first publish). */
function defaultContentPayload() {
  return {
    version: 0,
    updatedAt: new Date().toISOString(),
    ...normalizeContent(null),
  };
}

module.exports = {
  SCHEMA_VERSION,
  ALLOWED_ICONS,
  LIMITS,
  MAX_LEN,
  DEFAULT_CONTENT,
  normalizeContent,
  migrateContent,
  defaultContentPayload,
};
