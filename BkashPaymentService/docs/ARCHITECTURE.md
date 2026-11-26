# bKash Payment Module — Architecture & System Design

**Project:** Yes Parking (`yes-parking-ccc-api`)
**Module:** `BkashPaymentService`
**Status:** Design — approved scope, implementation not started
**Gateway:** bKash Tokenized Checkout API (v1.2.0-beta)

---

## 1. Purpose

Let app users pay for **any** online payment in Yes Parking with bKash, as an alternative to SSLCommerz:

| Payment type | Existing SSLCommerz entry point | Business action after payment |
|---|---|---|
| Advance Payment | `PUT /api/v2/bookings/:id/advance-payment` | `BookingService.checkinByUser` |
| Extension Payment | `PUT /api/v2/bookings/:id/extend-payment` | `BookingService.completeExtendRequest` |
| Due Payment | `PUT /api/v2/bookings/:id/extend-due-payment-user` | `BookingService.completeExtendDuePaymentByUser` |

The app shows both options. Choosing bKash calls the new bKash endpoints; choosing SSLCommerz keeps calling the existing ones.

### 1.1 Payment method selection

```mermaid
flowchart TD
    U[User taps Pay in app] --> Q{Payment method?}
    Q -->|SSLCommerz| S["Existing endpoint<br/>PUT /api/v2/bookings/:id/advance-payment<br/>(or extend-payment / extend-due-payment-user)"]
    S --> S2[Existing SSLCommerz flow<br/>UNCHANGED]
    Q -->|bKash| B["New endpoint<br/>PUT /api/v2/bkash/bookings/:id/advance-payment<br/>(or extend-payment / extend-due-payment)"]
    B --> B2[New bKash flow]
    S2 --> R[Same result: Payment Completed + booking updated]
    B2 --> R
```

- The two paths share **no new code** and the SSLCommerz path is not modified in any way.
- Both end in the same `Payment` collection and the same `BookingService` actions, so bookings, history and reports look identical whichever method was used (`paymentMethod` = `"SSLCommerz"` or `"Bkash"`).
- If bKash is disabled or down, the SSLCommerz option keeps working.

## 2. Constraints (hard rules)

1. **Zero modification of existing code.** No edits to existing routes, controllers, services, models, enums, locale files or views.
2. **New files only**, developed in the standalone folder `E:\Office\YesParking\BkashPaymentService\`, mirroring Yes Parking's `src/` paths so integration is a straight copy.
3. **Single integration exception:** three one-line registrations, placed exactly where Yes Parking already registers routes and cron jobs (§15) — registration only, no behaviour change. Done by the developer at integration time.
4. **Failure isolation:** a bKash outage or misconfiguration must never affect SSLCommerz, bookings, or existing cron jobs.
5. **Follow existing conventions:** Express 4, TypeScript (CommonJS, strict), Mongoose 7, zod, static-method classes, `sendApiResponse`, `CustomValidationError(translate(key))`, pino `logger`, `cron` package, luxon.
6. Existing code is **imported and used, never changed**: `Payment`, `Booking`, `User`, `ParkingSpace` models; `BookingService`, `PromoCodeService`; `generateRandomTransactionId`; `sendApiResponse`; `translate`; `logger`; `AuthenticateToken`.

### Non-goals (v1)

- Refunds (gateway method may exist; no endpoint).
- bKash agreement / saved-wallet (tokenized agreement) payments.
- Agent-side online bKash (agents keep recording offline "Bkash" as today).
- Changes to the existing SSLCommerz flow.

---

## 3. System context

```mermaid
flowchart LR
    App[Mobile App] -- "1. PUT /api/v2/bkash/... (JWT)" --> API
    App -- "2. opens bkashURL in WebView" --> BK[bKash Checkout Page]
    BK -- "3. browser redirect /web/bkash/callback" --> API
    API -- "token / create / execute / query" --> BKAPI[bKash Tokenized API]
    API --> DB[(MongoDB)]
    subgraph API[Yes Parking API process]
      direction TB
      Existing[Existing modules<br/>Booking, Payment, SSLCommerz...]
      Bkash[bKash module<br/>new files only]
      Bkash -- "imports & calls (read/use only)" --> Existing
    end
```

The bKash module lives **inside** the Yes Parking process after integration (same Express app, same MongoDB connection, same auth middleware). It is not a separate microservice.

---

## 4. Module structure

Paths mirror `yes-parking-ccc-api/src/`:

```
BkashPaymentService/
  src/
    config/bkash.ts                         typed env config (same style as config/mongodb.ts, config/redis.ts)
    models/BkashPayment.ts                  gateway transaction record
    api/v2/routes/BkashRoute.ts             /api/v2/bkash/*
    api/v2/controllers/BkashController.ts   3 app endpoints
    api/v2/validations/BkashValidation.ts   zod schemas
    api/v2/services/BkashGatewayService.ts  HTTP to bKash ONLY (no DB, no business)
    api/v2/services/BkashPaymentService.ts  orchestration + business rules
    web/routes/BkashWebRoute.ts             /web/bkash/*
    web/controllers/BkashWebController.ts   callback + result pages
    web/views/bkashPaymentPending.ejs       "confirming your payment" page
    utils/BkashReconcileUtils.ts            cron safety net
  scripts/bkash-sandbox-test.ts             gateway smoke test against sandbox
  docs/ARCHITECTURE.md                      this document
  .env.example
  INTEGRATION.md
```

### Layering and dependency direction

```mermaid
flowchart TD
    R[BkashRoute / BkashWebRoute] --> C[BkashController / BkashWebController]
    C --> PS[BkashPaymentService]
    U[BkashReconcileUtils - cron] --> PS
    PS --> GS[BkashGatewayService]
    PS --> BM[(BkashPayment model)]
    PS --> EX[Existing: Payment, Booking, User, ParkingSpace,<br/>BookingService, PromoCodeService]
    GS --> CFG[config/bkash]
    GS --> HTTP[(bKash API)]
```

| Component | Responsibility | Must NOT |
|---|---|---|
| `BkashGatewayService` | Token lifecycle; `create`, `execute`, `query` HTTP calls; timeouts; response normalisation; secret redaction | Touch DB or booking logic |
| `BkashPaymentService` | Validate booking, compute amount, create records, handle callback, claim/execute/finalize, apply booking action, reconcile | Call bKash HTTP directly |
| `BkashController` | Auth checks (user only), zod validation, `sendApiResponse` | Contain business logic |
| `BkashWebController` | Handle browser callback, redirect to result pages, render views | Trust `status` query param |
| `BkashReconcileUtils` | Schedule reconcile every 5 min, catch all errors | Contain business logic |

### 4.1 Yes Parking conventions followed

| Convention (from existing code) | How the module follows it |
|---|---|
| Controllers/services are classes with `public static async` methods, default-exported | `class BkashPaymentService { public static async ... }` + `export default BkashPaymentService` |
| Routes export `{ router as XRoute }`; listed as `router.METHOD(path, AuthenticateToken, Controller.method)` | `export { router as BkashRoute }`, `export { router as BkashWebRoute }` |
| Routers mounted in `api/v2/routes/index.ts` and `web/routes/index.ts`; crons imported in `src/index.ts` | Same places (§15) — no new registration pattern |
| Request flow route → `AuthenticateToken` → controller → `zod.parse` → service | Same |
| Auth via `req.query.jwtUserId` / `jwtUserType`; agents rejected on user endpoints with `validationError.unauthorized` | Same check as `BookingController.duePaymentByUser` |
| Validation = zod schema factory `export const XValidation = () => z.object({...})` | `BkashValidation.ts` same shape |
| Responses via `sendApiResponse(res, {success, status, message, data, errors})`; controller catch returns `status: 400` + `error.issues` handling | Same envelope and catch block, so the app parses it identically |
| Services throw `CustomValidationError(translate(key))`; unknown errors become `translate("validationError.common.faild")` | Same |
| Models: `IThing extends Document` + `new Schema<IThing>({...}, {timestamps:true})` + `export const Thing = model<IThing>(...)`; enums as const string arrays | `IBkashPayment` / `BkashPayment` same pattern |
| External HTTP with `axios` | Same |
| Cron via `cron` package `new CronJob(...)` with try/catch + `logger.error` | Same as `BookingAutoCompleteUtils.ts` |
| Result pages via `res.render(view, { pageTitle })` with existing ejs views | Same; reuses `paymentSuccess` / `paymentFailed` / `paymentCancel` |
| `transactionId` from `generateRandomTransactionId()`; `Payment` row created like `createPaymentLog` | Same |
| JSDoc block on each public method; 2-space indent like `OnlinePaymentService.ts` | Same |
| i18n keys | Only existing keys reused (`common.successful`, `common.notFound`, `validationError.*`) — locale files untouched |

### 4.2 Existing patterns deliberately NOT copied

These exist in the current code but are defects; copying them into a payment module would be unsafe:

| Existing pattern | Problem | Module does instead |
|---|---|---|
| Empty `catch {}` in web payment handlers | Request hangs / errors hidden | Always log and always respond |
| `res.send().status(200)` | Status set after send — always 200 | Correct order |
| `!!process.env.SSLCOMMERZ_IS_LIVE` | `"false"` becomes `true` | `=== "true"` |
| `payment.save()` without `await`; `return promise` inside `try` without `await` | Errors escape the `catch` | Every async call awaited |
| `console.log` leftovers | Noise, possible data leaks | `logger` only, secrets redacted |
| Status changes via read-modify-`save()` | Race between concurrent requests | Atomic conditional `findOneAndUpdate` |

---

## 5. Data design

### 5.1 New collection: `BkashPayment`

| Field | Type | Notes |
|---|---|---|
| `payment` | ObjectId → `Payment` | the existing payment log row |
| `booking` | ObjectId → `Booking` | indexed |
| `user` | ObjectId → `User` | indexed |
| `paymentType` | enum | `Advance Payment` / `Extension Payment` / `Due Payment` (same strings as `Payment`) |
| `invoiceNumber` | string, **unique** | = `Payment.transactionId`; sent as `merchantInvoiceNumber` |
| `amount` | number | server-computed BDT; sent as `amount.toFixed(2)` |
| `bkashPaymentId` | string, **unique sparse** | bKash `paymentID` |
| `trxId` | string, **unique sparse** | bKash `trxID` on completion |
| `status` | enum | see state machine §6 |
| `lockedUntil` | Date | lease for exactly-once processing |
| `bookingApplied` | boolean | business action done |
| `applyAttempts` | number | retry counter |
| `applyError` | string | last error |
| `needsManualReview` | boolean, indexed | money taken but cannot be applied |
| `reviewReason` | string | `BOOKING_STATE_CHANGED`, `DUPLICATE`, `AMOUNT_MISMATCH`, `APPLY_FAILED` |
| `logs` | array `{step, at, request, response}` | raw gateway I/O, secrets/token redacted |
| `createdAt` / `updatedAt` | Date | `timestamps: true` |

Indexes: `invoiceNumber` (unique), `bkashPaymentId` (unique, sparse), `trxId` (unique, sparse), `{status, createdAt}` (reconcile scan), `{bookingApplied, status}`, `needsManualReview`.

### 5.2 Existing collection `Payment` — used, not changed

A `Payment` row is created exactly as SSLCommerz does today:

- `transactionId` from existing `generateRandomTransactionId()`
- `paymentMethod: "Bkash"` (already an allowed enum value — no model change)
- `paymentStatus` uses only existing values: `Initiated`, `Completed`, `Failed`, `Cancelled`
- `paymentLog` stores the final bKash execute/query response

This keeps existing reports, booking history and data-sync behaviour consistent. Online vs agent-collected bKash is distinguishable by the presence of a `BkashPayment` row.

### 5.3 Status mapping

| `BkashPayment.status` | `Payment.paymentStatus` |
|---|---|
| Initiated | Initiated |
| Processing | Initiated |
| Completed | Completed |
| Failed / Expired | Failed |
| Cancelled | Cancelled |

---

## 6. Payment state machine

```mermaid
stateDiagram-v2
    [*] --> Initiated: create OK
    [*] --> Failed: create failed
    Initiated --> Processing: atomic claim (callback success / cron)
    Initiated --> Cancelled: callback cancel
    Initiated --> Failed: callback failure
    Initiated --> Expired: cron, bKash says expired / >24h
    Processing --> Completed: execute or query confirms Completed
    Processing --> Failed: execute/query definitive failure
    Processing --> Processing: outcome unknown (lease expires, cron retries)
    Completed --> [*]
```

Rules:
- Transitions are done with **atomic conditional updates** (`findOneAndUpdate` with the expected current status). Illegal transitions are no-ops.
- `Completed`, `Failed`, `Cancelled`, `Expired` are terminal.
- `bookingApplied` is tracked separately: a payment can be `Completed` with `bookingApplied: false` until the business action succeeds.

---

## 7. Flows

### 7.1 Start payment

```mermaid
sequenceDiagram
    participant App
    participant C as BkashController
    participant S as BkashPaymentService
    participant G as BkashGatewayService
    participant DB as MongoDB
    participant B as bKash API
    App->>C: PUT /api/v2/bkash/bookings/:id/{advance|extend|due}-payment
    C->>C: reject agents, zod validate
    C->>S: init{Type}(userId, bookingId, ...)
    S->>DB: load booking (owner + state check), compute amount
    alt Advance with 100% promo
        S->>DB: Payment Completed (amount 0), checkinByUser
        S-->>App: {redirect:"bookingDetails", booking}
    else Normal
        S->>DB: create Payment (Initiated) + BkashPayment (Initiated)
        S->>G: create(amount, invoiceNumber, callbackURL, payerReference)
        G->>B: token (cached) + POST /create
        B-->>G: paymentID, bkashURL
        S->>DB: save bkashPaymentId + log
        S-->>App: {redirect:"paymentGateway", redirectGatewayURL: bkashURL}
    end
```

Per-type validation (copied from the existing method, with a comment naming the source):

| Type | Preconditions | Amount |
|---|---|---|
| Advance | booking owned by user, `bookingStatus == "Booked"`; optional promo via `PromoCodeService.applyPromocode` | `booking.package.price − discount` |
| Extension | owned, `Checkin`, `package.durationType == "Minute"`; selected package exists, same category, `Minute`; sets `booking.requestedExtendPackage` | selected package `price` |
| Due | owned, `hasDue == true`, `dueAmount > 0` | `booking.dueAmount` |

**Write ordering without Mongo transactions.** The existing MongoDB may not be a replica set, so multi-document transactions are not relied on. Order is: `Payment` → `BkashPayment` → bKash `create`. Each later step that fails compensates the earlier ones (marks them `Failed`). The unique `invoiceNumber` prevents duplicates, and any orphan left by a crash between steps is still `Initiated` with no `bkashPaymentId` — the reconcile job marks it `Expired`. Nothing stays half-created.

**Double-tap protection (idempotent init).** If the same user starts the same payment type for the same booking while an `Initiated` bKash payment with a valid `bkashURL` exists (created < 2 min ago), the existing `bkashURL` is returned instead of creating a second bKash payment. *(bKash URL reuse window to be confirmed in sandbox.)* This prevents most duplicate charges at the source; the `DUPLICATE` review flag (§7.3) is the backstop.

### 7.2 Callback (browser returns from bKash)

```mermaid
sequenceDiagram
    participant Br as Browser/WebView
    participant W as BkashWebController
    participant S as BkashPaymentService
    participant G as BkashGatewayService
    participant DB as MongoDB
    Br->>W: GET /web/bkash/callback?paymentID&status
    W->>S: handleCallback(paymentID, status)
    alt status cancel / failure
        S->>DB: Initiated -> Cancelled/Failed (+ Payment)
        W-->>Br: redirect /web/bkash/{cancel|failed}/:tx
    else status success
        S->>DB: atomic claim Initiated -> Processing (lease 60s)
        alt claim lost (already handled)
            W-->>Br: redirect to page for current status
        else claim won
            S->>G: execute(paymentID)
            alt execute OK (0000 + Completed)
                S->>S: verify amount + invoiceNumber
            else timeout / unclear
                S->>G: query(paymentID)
            end
            S->>DB: Completed (+ trxId, Payment Completed)
            S->>S: applyBookingAction()
            W-->>Br: redirect /web/bkash/success/:tx
        end
    end
```

- The `status` query parameter is **never trusted** for success; only `execute`/`query` results are.
- If the final outcome is still unknown → status stays `Processing`, user sees `/web/bkash/pending/:tx`, cron completes it.

### 7.3 Apply booking action (idempotent)

Re-check the booking state **at apply time**, exactly as the existing SSLCommerz IPN does:

| Type | Required state | Call |
|---|---|---|
| Advance | `bookingStatus == "Booked"` | `BookingService.checkinByUser(booking.user, booking._id, payment.discountAmount)` |
| Extension | `Checkin` + `requestedExtendPackage` + amount matches | `BookingService.completeExtendRequest(booking)` |
| Due | `hasDue == true` | `BookingService.completeExtendDuePaymentByUser(booking)` |

Outcomes:
- Success → `bookingApplied: true`.
- State no longer valid (e.g. booking auto-cancelled by the existing 1-hour cron while user was paying) → `needsManualReview: true`, `reviewReason: BOOKING_STATE_CHANGED`. Money is recorded for refund.
- Another completed bKash payment already applied for the same booking + type → `reviewReason: DUPLICATE`.
- Exception → `bookingApplied: false`, `applyAttempts++`, cron retries.

### 7.4 Reconcile (cron safety net)

bKash Tokenized Checkout has no server-to-server IPN. If the user closes the WebView after entering the PIN, our callback never runs. The reconcile job closes that gap.

```mermaid
flowchart TD
    T[Every 5 min] --> A[Find Initiated / Processing-with-expired-lease<br/>older than 3 min, younger than 24h]
    A --> B[Atomic claim each]
    B --> Q[query paymentID]
    Q -->|Completed| F[Finalize + apply booking action]
    Q -->|Authorized, not executed| E[execute -> finalize]
    Q -->|Initiated, still young| R[Release, try next run]
    Q -->|Expired / Failed| X[Mark Expired/Failed]
    T --> P[Find Completed with bookingApplied=false]
    P --> RA[Retry apply, max 10 attempts]
    RA -->|exhausted| MR[needsManualReview: APPLY_FAILED]
```

- Multi-instance safe (pm2 cluster): the atomic claim/lease guarantees one processor per payment.
- Entire job wrapped in try/catch; it can never crash the server.
- Records older than 24h still `Initiated` are marked `Expired` without further calls.

> **To verify in sandbox before finalising:** the exact `transactionStatus` values returned by `query` for "authorized but not executed" and for expired payments, and the payment validity window.

---

## 8. bKash gateway integration

| Item | Value |
|---|---|
| Sandbox base | `https://tokenized.sandbox.bka.sh/v1.2.0-beta/tokenized/checkout` |
| Live base | `https://tokenized.pay.bka.sh/v1.2.0-beta/tokenized/checkout` |
| Grant token | `POST /token/grant` — headers `username`, `password`; body `app_key`, `app_secret` |
| Refresh token | `POST /token/refresh` — + `refresh_token` |
| Create | `POST /create` — headers `Authorization: <id_token>`, `X-APP-Key`; body `mode:"0011"`, `payerReference`, `callbackURL`, `amount`, `currency:"BDT"`, `intent:"sale"`, `merchantInvoiceNumber` |
| Execute | `POST /execute` — `{paymentID}` |
| Query | `POST /payment/status` — `{paymentID}` |
| Success criterion | `statusCode == "0000"` **and** `transactionStatus == "Completed"` |

Gateway rules:
- **Token:** cached in memory per process; refreshed 5 min before expiry; concurrent callers share one in-flight grant (single-flight); on invalid-token response → re-grant once and retry that call.
- **Timeouts:** every call has an axios timeout. **`execute` is never auto-retried** — ambiguity is resolved by `query`.
- **Normalisation:** gateway returns a typed result (`ok` / `failed(code,msg)` / `unknown`) so the payment service never parses raw bKash payloads.
- **Redaction:** `app_secret`, `password`, `id_token`, `refresh_token` never appear in logs or `BkashPayment.logs`.

---

## 9. API contract

### App endpoints (JWT via existing `AuthenticateToken`, users only)

| Method & path | Body | Success `data` |
|---|---|---|
| `PUT /api/v2/bkash/bookings/:bookingId/advance-payment` | `{ promocode?: string }` | `{redirect:"paymentGateway", redirectGatewayURL}` or `{redirect:"bookingDetails", booking}` |
| `PUT /api/v2/bkash/bookings/:bookingId/extend-payment` | `{ package: string }` | `{redirect:"paymentGateway", redirectGatewayURL}` |
| `PUT /api/v2/bkash/bookings/:bookingId/extend-due-payment` | — | `{redirect:"paymentGateway", redirectGatewayURL}` |

Response envelope = existing `sendApiResponse` (`{success, status, message, data, errors}`), identical to SSLCommerz endpoints, so the app reuses its handling.

### Browser endpoints (public, no JWT)

| Path | Behaviour |
|---|---|
| `GET /web/bkash/callback?paymentID&status` | bKash redirect target; processes and redirects |
| `GET /web/bkash/success/:transactionId` | renders existing `paymentSuccess` view |
| `GET /web/bkash/failed/:transactionId` | renders existing `paymentFailed` view |
| `GET /web/bkash/cancel/:transactionId` | renders existing `paymentCancel` view |
| `GET /web/bkash/pending/:transactionId` | renders new `bkashPaymentPending` view |

The app WebView must detect these four result URLs (same technique it uses for `/web/pymnt/*` today).

Why not reuse `/web/pymnt/*`: the existing `cancel`/`failed` handlers have an empty `catch`, so when the payment is not `Initiated` the browser never receives a response. New pages avoid that without touching existing code.

---

## 10. Security

| Threat | Control |
|---|---|
| Forged success callback | Success only from server-side `execute`/`query`; `status` param ignored for success |
| Amount tampering | Amount computed server-side; verified against bKash response before completing |
| Paying for another user's booking | `booking.user == jwtUserId` check; agents rejected |
| Double processing / replay | Atomic claim + lease; terminal states; unique `bkashPaymentId` / `trxId` |
| Credential leakage | Env-only secrets; redaction in logs; never returned in API responses |
| Live/sandbox mix-up | `BKASH_IS_LIVE === "true"` strict parse (avoids `!!"false"` pitfall) |
| Transport | HTTPS required for callback domain in production |

---

## 11. Failure modes

| Failure | Behaviour |
|---|---|
| bKash env missing | Module logs warning, bKash endpoints return error; rest of server unaffected |
| bKash down on create | Records marked Failed; user gets error; can retry or use SSLCommerz |
| Timeout on execute | `query` decides; if still unknown → Processing → cron |
| User closes app after PIN | Cron finds it, executes/finalizes, applies booking action |
| Callback hit twice | Second request loses claim, just redirects to current result |
| Server crash mid-processing | Lease expires; cron reclaims |
| Booking update throws | Payment stays Completed; cron retries (max 10) then manual review |
| Booking auto-cancelled during payment | Manual review (`BOOKING_STATE_CHANGED`) for refund |
| Two bKash payments for same booking | Second flagged `DUPLICATE` for refund |
| Multiple API instances | Claim/lease prevents duplicate processing |

---

## 12. Configuration

| Env var | Purpose |
|---|---|
| `BKASH_IS_LIVE` | `"true"` → live base URL, anything else → sandbox |
| `BKASH_APP_KEY` | bKash app key |
| `BKASH_APP_SECRET` | bKash app secret |
| `BKASH_USERNAME` | bKash username |
| `BKASH_PASSWORD` | bKash password |
| `BKASH_TIMEOUT_MS` | HTTP timeout (default 30000) |
| `APP_URL` *(existing)* | base for `callbackURL` |

---

## 13. Observability

- pino `logger` with `[bkash]` prefix and `invoiceNumber` / `bkashPaymentId` on every line.
- `BkashPayment.logs` holds the full redacted gateway trail per payment.
- Operational queries:
  - stuck: `{status: {$in: ["Initiated","Processing"]}, createdAt: {$lt: now-30m}}`
  - action needed: `{needsManualReview: true}`
  - unapplied: `{status: "Completed", bookingApplied: false}`

---

## 14. Testing strategy

1. **Type safety:** module copied into a temporary copy of `yes-parking-ccc-api`, `npx tsc --noEmit` must pass. The real repo is never modified.
2. **Gateway smoke test:** `scripts/bkash-sandbox-test.ts` — grant → create → open URL → execute → query.
3. **Scenario checklist (sandbox):**

| # | Scenario | Expected |
|---|---|---|
| 1 | Advance success | Payment Completed, booking Checkin |
| 2 | Extension success | Extension added, expected checkout updated |
| 3 | Due success | `hasDue` false |
| 4 | User cancels on bKash page | Cancelled, cancel page |
| 5 | Insufficient balance / wrong PIN | Failed, failed page |
| 6 | Close WebView after PIN | Cron completes within ~5 min |
| 7 | Same callback twice | Applied once |
| 8 | Two payments for one booking | Second flagged DUPLICATE |
| 9 | Execute timeout (simulated) | Resolved by query / cron |
| 10 | Booking auto-cancelled mid-payment | Manual review |
| 11 | 100% promo | No bKash call, direct check-in |
| 12 | bKash env missing | Server starts, other APIs fine |

---

## 15. Integration procedure (later)

1. Copy `BkashPaymentService/src/*` into `yes-parking-ccc-api/src/` at identical paths (all filenames are new — nothing is overwritten):

   | From `BkashPaymentService/` | To `yes-parking-ccc-api/` |
   |---|---|
   | `src/config/bkash.ts` | `src/config/bkash.ts` |
   | `src/models/BkashPayment.ts` | `src/models/BkashPayment.ts` |
   | `src/api/v2/routes/BkashRoute.ts` | `src/api/v2/routes/BkashRoute.ts` |
   | `src/api/v2/controllers/BkashController.ts` | `src/api/v2/controllers/BkashController.ts` |
   | `src/api/v2/validations/BkashValidation.ts` | `src/api/v2/validations/BkashValidation.ts` |
   | `src/api/v2/services/BkashGatewayService.ts` | `src/api/v2/services/BkashGatewayService.ts` |
   | `src/api/v2/services/BkashPaymentService.ts` | `src/api/v2/services/BkashPaymentService.ts` |
   | `src/web/routes/BkashWebRoute.ts` | `src/web/routes/BkashWebRoute.ts` |
   | `src/web/controllers/BkashWebController.ts` | `src/web/controllers/BkashWebController.ts` |
   | `src/web/views/bkashPaymentPending.ejs` | `src/web/views/bkashPaymentPending.ejs` |
   | `src/utils/BkashReconcileUtils.ts` | `src/utils/BkashReconcileUtils.ts` |

   Because the folders match one-to-one, copying the whole `src/` folder over the project's `src/` gives the same result. `scripts/`, `docs/` and `.env.example` are reference only.
2. Register, in the same places existing routes and crons are registered (one line + one import each):
   - `src/api/v2/routes/index.ts` → `router.use("/bkash", BkashRoute);`
   - `src/web/routes/index.ts` → `router.use("/bkash", BkashWebRoute);`
   - `src/index.ts` → `import './utils/BkashReconcileUtils';`
3. Add `BKASH_*` variables to `.env`.
4. `npm run copy-views` (picks up the new `.ejs`), build, restart.
5. Hand the app team: 3 endpoints + 4 result URLs.

## 16. Go-live checklist

- [ ] Live credentials set, `BKASH_IS_LIVE=true`
- [ ] Callback domain (HTTPS) registered with bKash
- [ ] Production server IP whitelisted by bKash
- [ ] bKash UAT / approval completed
- [ ] One real low-value payment verified end-to-end per payment type
- [ ] Monitoring query for `needsManualReview` agreed with operations

## 17. Implementation phases

| Phase | Deliverable | Checkpoint |
|---|---|---|
| 1 | config, model, gateway service, sandbox script | Developer runs sandbox script |
| 2 | payment service init flows + 3 endpoints | Review |
| 3 | callback, result pages, booking action | Review |
| 4 | reconcile cron | Review |
| 5 | type-check against Yes Parking copy, `INTEGRATION.md` | Hand-over |
