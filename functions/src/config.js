const {
  onCall,
  onRequest,
  HttpsError,
  MAPS_PLATFORM_API_KEY,
  RECAPTCHA_SITE_KEY,
  VAPID_KEY,
  RAZORPAY_KEY_ID_LIVE,
  RAZORPAY_KEY_ID_TEST,
  detectRuntimeMode,
  getDb,
} = require("./common");

exports.getPublicConfig = onCall(
  {
    enforceAppCheck: false,
    cors: true,
    secrets: [MAPS_PLATFORM_API_KEY, RECAPTCHA_SITE_KEY, VAPID_KEY, RAZORPAY_KEY_ID_LIVE, RAZORPAY_KEY_ID_TEST],
  },
  async (request) => {
    try {
      const mode = detectRuntimeMode(request);

      const mapsKey = MAPS_PLATFORM_API_KEY.value() || '';
      const recaptcha = RECAPTCHA_SITE_KEY.value() || '';
      const vapid = VAPID_KEY.value() || '';

      let razorpayKeyId = '';
      if (mode === 'live') {
        razorpayKeyId = RAZORPAY_KEY_ID_LIVE.value() || '';
      } else {
        razorpayKeyId = RAZORPAY_KEY_ID_TEST.value() || '';
      }

      return {
        mapsPlatformKey: mapsKey,
        recaptchaSiteKey: recaptcha,
        vapidKey: vapid,
        razorpayKeyId,
        mode,
      };
    } catch (err) {
      console.error('[getPublicConfig] error:', err);
      throw new HttpsError('internal', 'Failed to read public config');
    }
  }
);

// Public, unauthenticated, CORS-enabled HTTP endpoint (not onCall) so the static
// landing site (goldencares.in) can read it with a plain fetch() - no Firebase SDK,
// no auth. Mirrors the same activation thresholds the Flutter landing screen used
// to apply client-side before it was ported to the static site: only report real
// numbers once they're big enough to not look sparse/fake; otherwise `active: false`
// tells the caller to keep showing its own static "launch target" copy.
exports.getLandingStats = onRequest(
  {
    cors: true,
    region: 'asia-south1',
    // Public + unauthenticated, so this is the blast-radius cap if the Cloud Run
    // URL is ever hit directly instead of through the Hosting rewrite below (which
    // is the primary rate limit: Hosting's CDN caches the 5-minute response and
    // absorbs repeat traffic before it ever reaches the function).
    maxInstances: 5,
    concurrency: 40,
  },
  async (req, res) => {
    try {
      const doc = await getDb().collection('config').doc('landingStats').get();
      const data = doc.exists ? doc.data() : {};

      const familiesServed = data.familiesServed || 0;
      const certifiedCompanions = data.certifiedCompanions || 0;
      const hoursOfCompanionship = data.hoursOfCompanionship || 0;
      const familyRating = data.familyRating || 0;

      const active = familiesServed >= 10 && certifiedCompanions >= 10 && familyRating >= 3.0;

      res.set('Cache-Control', 'public, max-age=300, s-maxage=300');
      res.status(200).json({
        active,
        familiesServed,
        certifiedCompanions,
        hoursOfCompanionship,
        familyRating,
      });
    } catch (err) {
      console.error('[getLandingStats] error:', err);
      res.set('Cache-Control', 'no-store');
      res.status(200).json({ active: false });
    }
  }
);
