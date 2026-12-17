const { setGlobalOptions } = require("firebase-functions/v2");
// Single-region since the asia-south1/Mumbai migration completed and the us-central1
// copies were decommissioned. See REGION_MIGRATION_PLAN.md.
setGlobalOptions({ region: "asia-south1" });

module.exports = {
  ...require("./src/location"),
  ...require("./src/config"),
  ...require("./src/users"),
  ...require("./src/activation"),
  ...require("./src/kyc"),
  ...require("./src/caregiver_deletion"),
  ...require("./src/notifications"),
  ...require("./src/payments"),
  ...require("./src/bookings"),
  ...require("./src/scheduled"),
  ...require("./src/admin"),
  ...require("./src/partners"),
  ...require("./src/cms"),
};
