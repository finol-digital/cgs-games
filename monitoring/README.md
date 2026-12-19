# Production monitoring

With operator Application Default Credentials, set `MONITOR_EMAIL` to the existing CGS Games operator email and run `node scripts/setup-monitoring.mjs`. This creates missing resources by display name and corrects the legacy TLS threshold from 1,209,600 to 14 days. Other existing policies are unchanged. Review changes in Cloud Monitoring. The monthly budget compares project spending to the previous month; it does not cap spending.

After deploying `/api/health` to main, run `node scripts/setup-monitoring.mjs --health` with the same environment. This checks the live response before adding the minute-by-minute monitor. For `empty_catalog`, check visibility and publication history before changing data. For `query_failed`, inspect server logs, credentials and Firestore indexes. A nonempty catalog does not rule out partial data loss.

For push, register the operator's device in the Google Cloud mobile app and add that notification channel to the alert policies. Test delivery with a temporary failing check, then remove it. Do not break production for a test.

Firebase App Hosting sets the public Sentry DSN at build and runtime. Only the build gets `SENTRY_AUTH_TOKEN` from Secret Manager (`sentrySourceMapsToken`) to upload source maps to `finol-digital/cgs-games`. Never put this token in a public variable. Local builds without the token skip uploads. Error events retain matching bundle names and debug IDs, not request data or raw messages. Replay and tracing are off. Verify with a controlled exception after deployment.

The production smoke workflow runs twice hourly on main. Enable GitHub Actions failure notifications for the scheduled workflow owner. To reproduce locally: `npx playwright install chromium --only-shell`, then `npx playwright test monitoring/production.spec.ts --output=/tmp/cgs-smoke`. It never signs in, publishes, or changes data. Check the failing step before treating a runner or installation failure as an outage.
