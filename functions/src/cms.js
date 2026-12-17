/**
 * CMS Cloud Functions
 *
 * Publish path:
 *   Admin → adminSaveCmsDraft (writes Firestore content/app)
 *   Admin → adminPublishContent
 *     → reads Firestore content/app
 *     → atomically bumps currentVersion via runTransaction
 *     → writes immutable version snapshot to content/app/versions/{N}
 *     → stores the EXACT served JSON on the draft doc (`publishedPayload`)
 *     → best-effort archival copy to GCS (content.json + content/v{N}.json)
 *
 * Serving path (review fix #1):
 *   Client GET https://goldencares.in/content.json
 *     → Firebase Hosting rewrite (landing target, see firebase.json)
 *     → serveCmsContent (this file) reads `publishedPayload` from Firestore
 *       and streams it with short-lived public cache headers.
 *
 * Why not GCS-at-bucket-root? Firebase Hosting does not serve objects written
 * directly into the default bucket — it only serves files uploaded through
 * `firebase deploy --only hosting`. Writing content.json to the bucket root
 * (the previous approach) left https://goldencares.in/content.json 404ing
 * forever while the admin panel reported success. The GCS copies are therefore
 * archival artifacts only; Firestore is the single source of truth for what is
 * live, which also removes the split-brain risk of a non-transactional upload
 * failing after the publish transaction commits (review fix #3).
 *
 * Flutter NEVER calls any callable here — it reads this public endpoint only.
 */

const {
  admin,
  getDb,
  onCall,
  onRequest,
  HttpsError,
} = require("./common");

// Fix A: Import the battle-tested auth helpers from admin.js instead of
// maintaining weaker local copies. getAdminContext enforces the 8-h auth_time
// freshness check, single-active-session enforcement, and the forced password-
// change gate. assertPrimaryAdmin is the primary-only variant.
const { getAdminContext, assertPrimaryAdmin: _assertPrimaryCtx } = require("./admin");

// Schema v2: every section, default and max length lives in lib/cms_schema.js
// (mirrored by the admin editor and lib/content/content_model.dart). Payloads
// are migrated v1 → v2 on read so old drafts/versions keep working.
const {
  normalizeContent,
  migrateContent,
  defaultContentPayload,
} = require("../lib/cms_schema");

// How long serveCmsContent may keep the payload in instance memory. Short on
// purpose: a fresh publish must become visible quickly, and Hosting/CDN layers
// already absorb repeat traffic via the response Cache-Control headers.
const SERVE_MEMORY_CACHE_MS = 60 * 1000;

// Instance-level memo of the last payload served. Invalidated by publishes and
// rollbacks through invalidateCmsServeCache(); other instances simply age out
// within SERVE_MEMORY_CACHE_MS.
let serveCache = null;

function invalidateCmsServeCache() {
  serveCache = null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getHostingBucket() {
  const projectId = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT;
  if (!projectId) {
    throw new Error("GCLOUD_PROJECT env var is not set; cannot resolve storage bucket");
  }
  return admin.storage().bucket(projectId + ".appspot.com");
}

/**
 * Review fix #3: the GCS copies are best-effort archival artifacts only.
 * Nothing in the serving path depends on them, so a failure here must never
 * fail (or silently half-fail) a publish. The outcome is recorded on the
 * version document so admins can see artifact status in history.
 */
async function archiveContentFiles(versionRef, contentJson, version) {
  try {
    const bucket = getHostingBucket();
    const body = Buffer.from(contentJson, "utf8");
    const contentType = "application/json; charset=utf-8";

    await Promise.all([
      bucket.file("content.json").save(body, {
        metadata: {
          contentType: contentType,
          cacheControl: "public, max-age=300",
        },
      }),
      bucket.file("content/v" + version + ".json").save(body, {
        metadata: {
          contentType: contentType,
          cacheControl: "public, max-age=31536000, immutable",
        },
      }),
    ]);

    await versionRef.set(
      { artifactArchivedAt: admin.firestore.FieldValue.serverTimestamp() },
      { merge: true }
    );
  } catch (err) {
    console.error("[cms] archival upload failed for v" + version + ":", err);
    // Serving is unaffected — record the failure for observability only.
    try {
      await versionRef.set(
        {
          artifactError: String(err && err.message ? err.message : err),
          artifactErrorAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    } catch (recordErr) {
      console.error("[cms] failed to record artifact error:", recordErr);
    }
  }
}

// Fix A: Thin wrappers that delegate to getAdminContext / _assertPrimaryCtx
// imported from admin.js. The weaker local copies with the hardcoded email
// bypass and missing session checks have been removed.
async function assertAdmin(request) {
  const ctx = await getAdminContext(request);
  return ctx.email;
}

async function assertPrimaryAdmin(request) {
  const ctx = await _assertPrimaryCtx(request);
  return ctx.email;
}

// ---------------------------------------------------------------------------
// serveCmsContent — public HTTP endpoint behind the /content.json rewrite
//
// Mirrors the getLandingStats pattern (functions/src/config.js): unauthenticated,
// CORS-enabled onRequest so Flutter web (app.goldencares.in) can fetch it
// cross-origin and native clients can use plain http. Reads the exact payload
// stored by adminPublishContent/adminRollbackContent — one Firestore read,
// smoothed by the in-memory cache above.
// ---------------------------------------------------------------------------
exports.serveCmsContent = onRequest(
  {
    cors: true,
    region: "asia-south1",
    // Public + unauthenticated — cap the blast radius if the Cloud Run URL is
    // ever hit directly instead of through the Hosting rewrite.
    maxInstances: 5,
    concurrency: 40,
  },
  async function(req, res) {
    const setHeaders = function(res, cacheControl) {
      res.set("Content-Type", "application/json; charset=utf-8");
      res.set("Access-Control-Allow-Origin", "*");
      res.set("Cache-Control", cacheControl);
    };

    const now = Date.now();
    if (serveCache && serveCache.expiresAt > now) {
      setHeaders(res, serveCache.cacheControl);
      res.status(200).send(serveCache.body);
      return;
    }

    try {
      const snap = await getDb().collection("content").doc("app").get();
      const data = snap.exists ? snap.data() : null;
      const published =
        data && typeof data.publishedPayload === "string" && data.publishedPayload.length > 0
          ? data.publishedPayload
          : null;

      // Nothing published yet → serve bundled-equivalent defaults (v0) so first
      // installs get valid JSON instead of a 404. A v1 published payload is
      // migrated to the v2 shape on the fly; anything unparseable is served
      // verbatim rather than 503ing a working (if stale) file.
      let body = published || JSON.stringify(defaultContentPayload(), null, 2);
      if (published) {
        try {
          body = JSON.stringify(
            normalizeContent(migrateContent(JSON.parse(published))),
            null,
            2
          );
        } catch (parseErr) {
          console.warn("[serveCmsContent] payload not v2-migratable, serving as stored:", parseErr?.message || parseErr);
        }
      }

      // Short edge cache on the rolling file; immutable per-version artifacts
      // live in GCS. stale-while-revalidate lets the CDN serve slightly stale
      // JSON while fetching a fresh copy in the background.
      const cacheControl = "public, max-age=300, s-maxage=600, stale-while-revalidate=600";

      serveCache = {
        body: body,
        cacheControl: cacheControl,
        expiresAt: Date.now() + SERVE_MEMORY_CACHE_MS,
      };

      setHeaders(res, cacheControl);
      res.status(200).send(body);
    } catch (err) {
      console.error("[serveCmsContent] error:", err);
      // Never fail hard: clients treat non-200 as "keep cached/defaults".
      setHeaders(res, "no-store");
      res.status(503).json({ error: "content_unavailable" });
    }
  }
);

// ---------------------------------------------------------------------------
// adminSaveCmsDraft — available to all admins
// ---------------------------------------------------------------------------
exports.adminSaveCmsDraft = onCall(
  { region: "asia-south1" },
  async function(request) {
    const email = await assertAdmin(request);
    const raw = request.data && request.data.content;
    if (!raw || typeof raw !== "object") {
      throw new HttpsError("invalid-argument", "content must be a non-null object");
    }
    const db = getDb();

    // Fix F: fetch the existing draft first, migrate it v1 → v2, then merge the
    // incoming payload on top before normalizing. Without this, saving only
    // {contact:{...}} would overwrite every other section with factory defaults.
    const existingSnap = await db.collection("content").doc("app").get();
    const existing = existingSnap.exists ? existingSnap.data() : {};
    const existingV2 = normalizeContent(migrateContent(existing));
    const sanitized = normalizeContent(Object.assign({}, existingV2, raw));

    await db.collection("content").doc("app").set(
      Object.assign({}, sanitized, {
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedBy: email,
      }),
      { merge: true }
    );
    return { success: true };
  }
);

// ---------------------------------------------------------------------------
// adminGetCmsContent — available to all admins
// ---------------------------------------------------------------------------
exports.adminGetCmsContent = onCall(
  { region: "asia-south1" },
  async function(request) {
    await assertAdmin(request);
    const db = getDb();

    const draftSnap = await db.collection("content").doc("app").get();
    const draft = draftSnap.exists ? draftSnap.data() : null;

    const versionsSnap = await db
      .collection("content")
      .doc("app")
      .collection("versions")
      .orderBy("version", "desc")
      .limit(50)
      .get();

    const versions = versionsSnap.docs.map(function(d) {
      const v = d.data();
      return {
        version: v.version,
        publishedAt: v.publishedAt && v.publishedAt.toDate ? v.publishedAt.toDate().toISOString() : null,
        publishedBy: v.publishedBy || null,
        rolledBackFrom: v.rolledBackFrom || null,
        artifactError: v.artifactError || null,
      };
    });

    function serializeDraft(d) {
      if (!d) return null;
      const out = Object.assign({}, d);
      if (out.updatedAt && out.updatedAt.toDate) {
        out.updatedAt = out.updatedAt.toDate().toISOString();
      }
      if (out.lastPublishedAt && out.lastPublishedAt.toDate) {
        out.lastPublishedAt = out.lastPublishedAt.toDate().toISOString();
      }
      // Don't ship the full payload back to the panel — it renders sections
      // from the normalized draft returned below.
      delete out.publishedPayload;
      return out;
    }

    const serializedDraft = serializeDraft(draft);
    const draftContent = serializedDraft
      ? Object.assign(
          normalizeContent(migrateContent(serializedDraft)),
          {
            // Meta the editor displays next to the editable sections.
            currentVersion: Number(serializedDraft.currentVersion || 0),
            lastPublishedAt: serializedDraft.lastPublishedAt || null,
            lastPublishedBy: serializedDraft.lastPublishedBy || null,
          }
        )
      : defaultContentPayload();

    return {
      draft: draftContent,
      versions: versions,
    };
  }
);

// ---------------------------------------------------------------------------
// adminPublishContent — primary admins only
// ---------------------------------------------------------------------------
exports.adminPublishContent = onCall(
  { region: "asia-south1" },
  async function(request) {
    const email = await assertPrimaryAdmin(request);
    const db = getDb();

    // Fix B: use a Firestore transaction to atomically read currentVersion,
    // write the version snapshot, and bump currentVersion. Two concurrent
    // adminPublishContent calls will now contend on the transaction and one
    // will retry.
    let newVersion;
    let contentJson;
    let versionRef;

    await db.runTransaction(async (tx) => {
      const draftRef = db.collection("content").doc("app");
      const draftSnap = await tx.get(draftRef);
      const draftData = draftSnap.exists ? draftSnap.data() : {};

      const content = normalizeContent(migrateContent(draftData));
      const currentVersion = Number(draftData.currentVersion || 0);
      newVersion = currentVersion + 1;
      const now = new Date().toISOString();

      const payload = Object.assign({ version: newVersion, updatedAt: now }, content);
      contentJson = JSON.stringify(payload, null, 2);

      versionRef = db
        .collection("content")
        .doc("app")
        .collection("versions")
        .doc(String(newVersion));

      tx.set(versionRef, Object.assign({}, payload, {
        publishedAt: admin.firestore.FieldValue.serverTimestamp(),
        publishedBy: email,
      }));

      // Review fix #1: store the EXACT served JSON on the draft doc inside the
      // transaction. serveCmsContent streams this field, so the transaction —
      // not a follow-up GCS upload — is the atomic switch that moves the site.
      tx.set(draftRef, {
        currentVersion: newVersion,
        lastPublishedAt: admin.firestore.FieldValue.serverTimestamp(),
        lastPublishedBy: email,
        publishedPayload: contentJson,
      }, { merge: true });
    });

    invalidateCmsServeCache();

    // Archival only — failures recorded, never fatal (review fix #3).
    await archiveContentFiles(versionRef, contentJson, newVersion);

    return { success: true, version: newVersion };
  }
);

// ---------------------------------------------------------------------------
// adminRollbackContent — primary admins only
// ---------------------------------------------------------------------------

// Review fix (polish): keep the newest N pre-rollback backups so the drafts
// subcollection cannot grow unbounded. Older backups are pruned after each
// rollback; every published state remains permanently available in versions/.
const MAX_DRAFT_BACKUPS = 5;

async function pruneOldDraftBackups(db) {
  try {
    const snaps = await db
      .collection("content")
      .doc("app")
      .collection("drafts")
      .orderBy("backedUpAt", "desc")
      .offset(MAX_DRAFT_BACKUPS)
      .get();
    if (snaps.empty) return;
    const batch = db.batch();
    snaps.docs.forEach(function(d) {
      batch.delete(d.ref);
    });
    await batch.commit();
  } catch (err) {
    // Non-fatal housekeeping.
    console.error("[cms] draft backup prune failed:", err);
  }
}

exports.adminRollbackContent = onCall(
  { region: "asia-south1" },
  async function(request) {
    const email = await assertPrimaryAdmin(request);
    const rollbackVersion = Number((request.data && request.data.version) || 0);
    if (!rollbackVersion || rollbackVersion < 1) {
      throw new HttpsError("invalid-argument", "version must be a positive integer");
    }

    const db = getDb();

    // Verify historical version exists before starting the transaction.
    const historicalSnap = await db
      .collection("content")
      .doc("app")
      .collection("versions")
      .doc(String(rollbackVersion))
      .get();
    if (!historicalSnap.exists) {
      throw new HttpsError("not-found", "Version " + rollbackVersion + " not found");
    }
    const historical = historicalSnap.data();

    let newVersion;
    let contentJson;
    let versionRef;

    // Fix B + Fix D: atomic transaction prevents split-brain version increment;
    // draft is snapshotted to content/app/drafts/pre-rollback-{ts} so unsaved
    // edits are never permanently lost when the draft is overwritten.
    await db.runTransaction(async (tx) => {
      const draftRef = db.collection("content").doc("app");
      const draftSnap = await tx.get(draftRef);
      const draftData = draftSnap.exists ? draftSnap.data() : {};
      const currentVersion = Number((draftData.currentVersion) || 0);
      newVersion = currentVersion + 1;
      const now = new Date().toISOString();

      // Fix D: backup current draft before overwriting it.
      if (draftSnap.exists) {
        const backupRef = db
          .collection("content")
          .doc("app")
          .collection("drafts")
          .doc("pre-rollback-" + Date.now());
        tx.set(backupRef, Object.assign({}, draftData, {
          backedUpAt: admin.firestore.FieldValue.serverTimestamp(),
          backedUpBy: email,
          rolledBackToVersion: rollbackVersion,
        }));
      }

      const content = normalizeContent(migrateContent(historical));
      const payload = Object.assign({ version: newVersion, updatedAt: now }, content);
      contentJson = JSON.stringify(payload, null, 2);

      versionRef = db
        .collection("content")
        .doc("app")
        .collection("versions")
        .doc(String(newVersion));
      tx.set(versionRef, Object.assign({}, payload, {
        publishedAt: admin.firestore.FieldValue.serverTimestamp(),
        publishedBy: email,
        rolledBackFrom: rollbackVersion,
      }));

      // Replace draft wholesale with the rolled-back content (intentional —
      // this is what makes the rollback effective on the live site).
      // publishedPayload switches the served JSON atomically, same as publish.
      tx.set(draftRef, Object.assign({}, content, {
        currentVersion: newVersion,
        lastPublishedAt: admin.firestore.FieldValue.serverTimestamp(),
        lastPublishedBy: email,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedBy: email,
        publishedPayload: contentJson,
      }));
    });

    invalidateCmsServeCache();

    // Archival only — failures recorded, never fatal (review fix #3).
    await archiveContentFiles(versionRef, contentJson, newVersion);

    // Housekeeping is best-effort and must not delay the response path.
    pruneOldDraftBackups(db);

    return { success: true, version: newVersion, rolledBackFrom: rollbackVersion };
  }
);
