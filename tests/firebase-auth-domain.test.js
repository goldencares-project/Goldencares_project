import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Google OAuth redirects through authDomain's /__/auth/handler. App Hosting
// custom domains do not serve that path, so every build-time config must point
// at Firebase's hosted auth domain instead of the application domain.
const files = [
  "src/api/firebaseClient.js",
  "apphosting.yaml",
  ".env.example",
];

for (const file of files) {
  const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  assert.match(source, /golden-care-d4863\.firebaseapp\.com/, `${file} must use the Firebase OAuth handler domain`);
  assert.doesNotMatch(source, /VITE_FIREBASE_AUTH_DOMAIN[=?"':\s]*goldencares\.in/, `${file} must not use the App Hosting domain as authDomain`);
}
