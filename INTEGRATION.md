# Integration guide — bKash module into Yes Parking

Audience: the developer adding the module to `yes-parking-ccc-api`. Time needed: about 15 minutes plus a build and restart.

**Guarantee:** every module file is new; no existing file is overwritten. The only edits to existing files are three registration lines. Removing the module = delete the copied files and the three lines.

## 0. Before you start

- [ ] bKash merchant credentials for the target environment (sandbox or live).
- [ ] `APP_URL` of the server is the **public https** URL (bKash calls `APP_URL/web/bkash/callback`).
- [ ] That callback domain is **registered with bKash** for this merchant. Without it bKash rejects payment creation with error `2049`.
- [ ] Asked bKash (not in their public docs): the **live base URL** for Tokenized Checkout v2, registration of the callback domain (fixes `2049`), production server IP whitelisting, and UAT / sign-off steps.
- [ ] A recent database backup (the module only adds two new collections, but take one anyway).
- [ ] Yes Parking builds cleanly today (`npx tsc --noEmit` → 0 errors).

## 1. Copy the files

Copy the **contents** of `BkashPaymentService/src/` onto `yes-parking-ccc-api/src/`. Folder names match one-to-one, so a plain folder merge is correct.

| From `BkashPaymentService/src/` | New file in `yes-parking-ccc-api/src/` |
|---|---|
| `config/bkash.ts` | same path |
| `models/BkashPayment.ts`, `models/BkashToken.ts` | same path |
| `api/v2/routes/BkashRoute.ts` | same path |
| `api/v2/controllers/BkashController.ts` | same path |
| `api/v2/validations/BkashValidation.ts` | same path |
| `api/v2/schemas/bkashSchemas.ts` | same path (new folder) |
| `api/v2/types/bkashTypes.ts` | same path (new folder) |
| `api/v2/services/BkashGatewayService.ts`, `BkashTokenService.ts`, `BkashPaymentService.ts` | same path |
| `web/routes/BkashWebRoute.ts` | same path |
| `web/controllers/BkashWebController.ts` | same path |
| `web/views/bkashPaymentPending.ejs` | same path |
| `utils/BkashReconcileUtils.ts` | same path |

15 files. Windows (PowerShell, from the folder that contains both projects):

```powershell
robocopy BkashPaymentService\src yes-parking-ccc-api\src /E /XC /XN /XO
```

`/XC /XN /XO` makes robocopy skip any file that already exists, so nothing can be overwritten.

## 2. Add the three registrations

| File | Where | Add |
|---|---|---|
| `src/api/v2/routes/index.ts` | with the other imports | `import { BkashRoute } from "./BkashRoute";` |
| | before `export { router as v2Router };` | `router.use("/bkash", BkashRoute);` |
| `src/web/routes/index.ts` | with the other imports | `import { BkashWebRoute } from "./BkashWebRoute";` |
| | before `export { router as webRouter };` | `router.use("/bkash", BkashWebRoute);` |
| `src/index.ts` | after the existing imports | `import './utils/BkashReconcileUtils';` |

Result of the last one:

```ts
import './server';
import './utils/BookingAutoCompleteUtils';
import './utils/BkashReconcileUtils';
```

## 3. Environment variables

Add to the server `.env`:

```
BKASH_IS_LIVE=false
BKASH_APP_KEY=
BKASH_APP_SECRET=
BKASH_USERNAME=
BKASH_PASSWORD=
BKASH_TIMEOUT_MS=30000
```

- Use `BKASH_IS_LIVE=true` only for production. Only the exact string `true` enables live.
- `APP_URL` already exists in Yes Parking; it must be the public https URL.
- **Live base URL:** `BASE_URL.live` in `src/config/bkash.ts` is deliberately empty because bKash does not publish it. Set it to the value bKash gives you before going live; until then live mode reports "not configured" and refuses calls (fail closed).
- Never commit `.env` or paste credentials into tickets or chat.

## 4. Build and restart

```powershell
cd yes-parking-ccc-api
npx tsc --noEmit          # must report 0 errors
npx tsc                   # compile to dist/
npm run copy-views        # copies bkashPaymentPending.ejs into dist/web/views
# restart the process (pm2 restart <name> / your usual way)
```

Do not skip `copy-views`: without it `/web/bkash/pending/...` fails to render.

## 5. Verify

1. The server starts normally. A missing or invalid `BKASH_*` setting is **not** reported at start-up: the first bKash call fails (the app gets `Operation failed.`) and the server log shows `bKash is not configured: <setting names>` (names only, never values).
2. MongoDB now has `bkashpayments` and `bkashtokens`; indexes are created automatically on first start.
3. `GET {APP_URL}/web/bkash/pending/healthcheck` returns an HTML page (public, touches no data, does not call bKash).
4. With a **user** JWT, `PUT {APP_URL}/api/v2/bkash/bookings/<id>/advance-payment` on a `Booked` booking returns `data.redirectGatewayURL`.
5. Existing SSLCommerz payment still works (it was not touched).
6. Pay one low-value booking per payment type (Advance, Extension, Due) in sandbox. Expected result per case is in `docs/API_TEST_GUIDE.md`.

## 6. Hand-over to the app team

App endpoints (user JWT; agents get `Unauthorized request`):

| Replaces SSLCommerz | bKash endpoint | Body |
|---|---|---|
| `PUT /api/v2/bookings/:id/advance-payment` | `PUT /api/v2/bkash/bookings/:id/advance-payment` | `{ promocode? }` |
| `PUT /api/v2/bookings/:id/extend-payment` | `PUT /api/v2/bkash/bookings/:id/extend-payment` | `{ package }` |
| `PUT /api/v2/bookings/:id/extend-due-payment-user` | `PUT /api/v2/bkash/bookings/:id/extend-due-payment` | — |

Open `data.redirectGatewayURL` in the WebView. Watch the WebView URL for:

| URL | Action |
|---|---|
| `/web/bkash/success/:id` | close WebView, refresh booking |
| `/web/bkash/failed/:id` | close WebView, show failure |
| `/web/bkash/cancel/:id` | close WebView |
| `/web/bkash/pending/:id` | close WebView, tell the user **not to pay again**, refresh after a few minutes |

The amount is always computed by the server; any amount sent by the app is ignored.

## 7. Operating it

- The reconcile cron runs inside the API process every 5 minutes. It finishes payments whose callback never arrived. It is safe with several instances.
- Monitoring queries (MongoDB, collection `bkashpayments`):
  - stuck: `{ status: { $in: ["Initiated","Processing"] }, createdAt: { $lt: <now - 30 min> } }`
  - needs a person: `{ needsManualReview: true }`
  - paid but booking not updated: `{ status: "Completed", bookingApplied: false }`
- bKash allows only 2 token requests per hour; the module shares one token between instances through the `bkashtokens` collection. Do not call bKash token endpoints by hand on the same credentials.
- No refunds in v1.

## 8. Rollback

1. Remove the three registration lines.
2. Delete the 15 copied files (and the empty `schemas/`, `types/` folders).
3. `npx tsc`, restart.

The `bkashpayments` / `bkashtokens` collections can stay; the records are the audit trail of real money movements. Existing SSLCommerz payments are unaffected at every step.

## 9. Go-live checklist

- [ ] Live credentials set, `BKASH_IS_LIVE=true`, `BASE_URL.live` filled from bKash
- [ ] `APP_URL` is https and its domain is registered with bKash as the callback domain
- [ ] Production server IP whitelisted by bKash
- [ ] bKash UAT / approval completed
- [ ] One real low-value payment verified end to end per payment type
- [ ] Monitoring for `needsManualReview` agreed with operations
- [ ] App team has switched the payment method selector and handles the 4 result URLs

## 10. Known limitation

Per-type booking checks (who may pay, booking state, package rules) are copied from the existing SSLCommerz methods because those methods cannot be called without starting an SSLCommerz payment, and existing code must not change. They live in one place, `BkashPaymentService`, each block naming its source method. If the team later allows editing existing code, that is the first refactor candidate (internal design notes, "DRY exception").
