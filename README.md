# BkashPaymentService

bKash (Tokenized Checkout v2) payment module for **Yes Parking**. It is developed standalone and added to `yes-parking-ccc-api` by copying `src/` — no existing Yes Parking file is modified except three one-line registrations.

Users choose **SSLCommerz** (existing endpoints, unchanged) or **bKash** (new `/api/v2/bkash/...` endpoints) for the three payment types: **Advance**, **Extension** and **Due**.

## Contents

1. [What is in this folder](#1-what-is-in-this-folder)
2. [Quick integration](#2-quick-integration-into-yes-parking)
3. [Run and test locally](#3-run-and-test-locally)
4. [Configuration](#4-configuration)
5. [API summary](#5-api-summary)
6. [Status and known blocker](#6-status-and-known-blocker)
7. [Documents](#7-documents)

---

## 1. What is in this folder

```
BkashPaymentService/
├── src/                          THE MODULE — mirrors yes-parking-ccc-api/src/ path for path
│   ├── config/bkash.ts                       typed env config, fail-closed when incomplete
│   ├── models/                               BkashPayment.ts (payment record), BkashToken.ts (shared access token)
│   ├── api/v2/
│   │   ├── routes/BkashRoute.ts              /api/v2/bkash/*   (3 app endpoints)
│   │   ├── controllers/BkashController.ts
│   │   ├── validations/BkashValidation.ts    zod request schemas
│   │   ├── schemas/bkashSchemas.ts           zod schemas for bKash responses
│   │   ├── types/bkashTypes.ts
│   │   └── services/
│   │       ├── BkashGatewayService.ts        HTTP calls to bKash only (create / execute / query)
│   │       ├── BkashTokenService.ts          access-token lifecycle (bKash allows 2 token calls/hour)
│   │       └── BkashPaymentService.ts        business rules, callback handling, reconcile
│   ├── web/
│   │   ├── routes/BkashWebRoute.ts           /web/bkash/*   (callback + result pages)
│   │   ├── controllers/BkashWebController.ts
│   │   └── views/bkashPaymentPending.ejs
│   └── utils/BkashReconcileUtils.ts          cron safety net (every 5 min)
├── docs/                         design and test documents (not copied into Yes Parking)
├── scripts/                      dev tooling and automated tests (not copied)
├── postman/                      Postman collection for manual API testing
├── docker-compose.yml            local TEST MongoDB + Redis (never production)
├── .env.example                  every setting the module and the dev tooling read
└── INTEGRATION.md                step-by-step hand-over guide (production)
```

Only `src/` goes into Yes Parking. Everything else is documentation or developer tooling.

## 2. Quick integration into Yes Parking

Full guide with checks and rollback: **[INTEGRATION.md](INTEGRATION.md)**. Summary:

1. **Copy** the contents of `BkashPaymentService/src/` over `yes-parking-ccc-api/src/` (all file names are new, nothing is overwritten).
2. **Register** — add exactly these lines to three existing files:

   | File | Add |
   |---|---|
   | `src/api/v2/routes/index.ts` | `import { BkashRoute } from "./BkashRoute";` and `router.use("/bkash", BkashRoute);` |
   | `src/web/routes/index.ts` | `import { BkashWebRoute } from "./BkashWebRoute";` and `router.use("/bkash", BkashWebRoute);` |
   | `src/index.ts` | `import './utils/BkashReconcileUtils';` |

3. **Configure** — add the `BKASH_*` variables (section 4) to the server `.env`. `APP_URL` must be the public **https** URL.
4. **Build and restart:** `npx tsc` and `npm run copy-views` (the new `.ejs` page must reach `dist/`), then restart the process.
5. **Tell the app team:** the 3 endpoints and 4 result URLs (section 5).

No new npm package is needed. No existing behaviour changes.

## 3. Run and test locally

Needs: Windows + PowerShell, Node.js, Docker Desktop, and `npm install` already done in `yes-parking-ccc-api` (sibling folder `..\yes-parking-ccc-api`).

First time: copy `.env.example` to `.env` and fill it in (section 4). `.env` is git-ignored — never commit it or hand it over.

All commands run from this folder:

| Task | Command |
|---|---|
| Type-check module against Yes Parking | `powershell -ExecutionPolicy Bypass -File scripts\verify.ps1` |
| Run the automated tests (97, stubbed bKash, test DB) | `powershell -ExecutionPolicy Bypass -File scripts\test.ps1` |
| Run one test file | `... scripts\test.ps1 -Filter phase4` |
| Start server on http://localhost:3000 (Ctrl+C stops) | `... scripts\start-server.ps1` |
| Create test user, bookings and Postman environment | `... scripts\seed.ps1` (second window, server running) |
| Call the bKash **sandbox** directly | `... scripts\sandbox.ps1 token` / `create 10` / `query <paymentID>` / `execute <paymentID>` |
| Rebuild only the dev workspace | `... scripts\workspace.ps1` |
| Remove the dev workspace | `... scripts\workspace.ps1 -Clean` |

Manual API testing with Postman: import `postman\bkash.postman_collection.json`, then the environment file written by `seed.ps1`. Expected results for every case: [docs/API_TEST_GUIDE.md](docs/API_TEST_GUIDE.md).

**How it works.** The module imports Yes Parking code (models, logger, services), so the scripts compile and run it inside a generated, disposable `.workspace/`: a fresh copy of `yes-parking-ccc-api`, with `src/` overlaid and the 3 registrations applied to the copy only. The real repository is only read. `node_modules` is linked, not installed.

> **Never delete `.workspace/` by hand** (Explorer, `rm -rf`, `Remove-Item -Recurse`). Its `node_modules` is a link to the real Yes Parking `node_modules`. Stop the server first, then use `scripts\workspace.ps1 -Clean`.

**Troubleshooting**

| Symptom | Cause and fix |
|---|---|
| `workspace.ps1` / `verify.ps1` / `test.ps1` fails with "being used by another process" | A server started from `.workspace\` (e.g. `npm run dev` / `start-server.ps1`) is still running and locks the folder. Stop it (Ctrl+C in its window, or end that `node.exe` in Task Manager), then run the command again |
| Tests fail to connect to MongoDB | Docker Desktop is not running (often after a reboot). Start it, then `docker compose up -d` |
| Sandbox `create` returns `2049` | bKash has not registered the callback domain for this merchant (`APP_URL`); only bKash can fix it |

Docker test infrastructure (`docker-compose.yml`): `docker compose up -d` / `ps` / `down` (keeps data) / `down -v` (deletes test data). Ports are bound to `127.0.0.1`; credentials come from `.env`. If you change `DEV_MONGO_ROOT_*` after the first start, run `docker compose down -v` first.

## 4. Configuration

| Variable | Required | Purpose |
|---|---|---|
| `BKASH_IS_LIVE` | no | Only the exact value `true` selects live; anything else is sandbox |
| `BKASH_APP_KEY`, `BKASH_APP_SECRET`, `BKASH_USERNAME`, `BKASH_PASSWORD` | yes | bKash merchant credentials |
| `BKASH_TIMEOUT_MS` | no | HTTP timeout for bKash calls (default 30000) |
| `APP_URL` | yes (existing) | Public base URL; bKash callback = `APP_URL/web/bkash/callback`. Must be `https://` in live mode |

If anything required is missing the module reports itself as not configured and refuses bKash calls; the rest of Yes Parking keeps running.

Local-test-only variables (not needed in production): `DEV_MONGO_ROOT_USER`, `DEV_MONGO_ROOT_PASSWORD`, `REDIS_PASSWORD`, `MONGODB_URI`, `JWT_SECRET` — see `.env.example`.

## 5. API summary

App endpoints (user JWT; agents are rejected):

| Method and path | Body |
|---|---|
| `PUT /api/v2/bkash/bookings/:bookingId/advance-payment` | `{ "promocode"?: string }` |
| `PUT /api/v2/bkash/bookings/:bookingId/extend-payment` | `{ "package": "<packageId>" }` |
| `PUT /api/v2/bkash/bookings/:bookingId/extend-due-payment` | — |

Success: `data.redirect = "paymentGateway"` with `redirectGatewayURL` (open it in the WebView), or `"bookingDetails"` when a 100 % promo skips payment. Responses use the existing `sendApiResponse` envelope (HTTP status is always 200; read `success` / `status` in the body).

WebView result URLs the app must watch: `/web/bkash/success/:id`, `/web/bkash/failed/:id`, `/web/bkash/cancel/:id`, `/web/bkash/pending/:id`. bKash itself calls `GET /web/bkash/callback`; the app never does.

## 6. Status and known blocker

Phases 0–5b are done and verified (type-check clean, 97 automated tests, independent audits). The bKash sandbox accepts our credentials and Authorization header (checked 2026-11-30). What remains is **Phase 6: real sandbox / live verification**, which is blocked outside the code:

- bKash rejects our callback URL with error `2049`. The public https callback domain must be registered for this merchant with bKash.
- The **live** base URL is not published in the bKash docs. `BASE_URL.live` in `src/config/bkash.ts` is intentionally empty, so live mode stays "not configured" until bKash confirms it.
- Production server IP whitelisting and bKash UAT approval are also required before go-live (checklist in INTEGRATION.md).

## 7. Documents

| File | Read it for |
|---|---|
| [INTEGRATION.md](INTEGRATION.md) | Hand-over: copy map, registrations, env, verification, rollback, go-live |
| [docs/FLOW.md](docs/FLOW.md) | Flow diagrams: big picture, payment steps, failure cases, status lifecycle, integration, go-live |
| [docs/API_TEST_GUIDE.md](docs/API_TEST_GUIDE.md) | Manual API tests and expected results |
