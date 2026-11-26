# bKash Payment Module — Implementation Guideline

This is the **working guideline** for building the module. Every phase is planned here before any code is written, and this file is updated as work progresses so nobody (human or AI) loses track.

- **What & why:** [ARCHITECTURE.md](./ARCHITECTURE.md) — read it first.
- **How & in what order:** this document.
- **Rule:** no phase starts without the developer's explicit approval. Each phase ends with a checkpoint review.

---

## 0. Progress tracker

| Phase | Name | Status | Approved by | Notes |
|---|---|---|---|---|
| D | Architecture & design | ✅ Done | — | `ARCHITECTURE.md` |
| 0 | Workspace & standards | ⬜ Not started | | |
| 1 | Config + bKash gateway + sandbox script | ⬜ Not started | | Needs sandbox credentials in `.env` |
| 2 | Data model (`BkashPayment`) | ⬜ Not started | | |
| 3 | Start-payment flows + app endpoints | ⬜ Not started | | |
| 4 | Callback, finalize, booking action, result pages | ⬜ Not started | | |
| 5 | Reconcile cron | ⬜ Not started | | |
| 6 | End-to-end verification + `INTEGRATION.md` + hand-over | ⬜ Not started | | |

Status legend: ⬜ Not started · 🟡 In progress · 🔵 In review · ✅ Done

---

## 1. Decision log

Decisions already made. Do not re-open without a reason recorded here.

| # | Decision | Reason |
|---|---|---|
| 1 | Standalone folder `BkashPaymentService/` mirroring Yes Parking `src/` | Boss requirement; zero risk to existing repo; integration = copy |
| 2 | No edits to existing code; only 3 one-line registrations at integration | Hard rule |
| 3 | bKash Tokenized Checkout, `mode: "0011"` (no agreement) | Standard one-off checkout |
| 4 | All 3 payment types (Advance, Extension, Due) | Requirement: bKash wherever user pays |
| 5 | App chooses method by calling a different endpoint | Existing SSLCommerz endpoints stay untouched |
| 6 | Reuse existing `Payment` rows with `paymentMethod: "Bkash"` | Existing enum value; reports stay consistent; no model change |
| 7 | Separate `BkashPayment` collection for gateway state | Needs fields `Payment` doesn't have (paymentID, trxID, lease, review flags) |
| 8 | Own result pages `/web/bkash/*` rendering existing views | Existing `/web/pymnt/cancel|failed` can hang (empty `catch`) |
| 9 | Reconcile cron inside API process, multi-instance safe via atomic claim + lease | bKash has no IPN; matches existing cron style |
| 10 | No Mongo transactions; ordered writes + compensation | Existing Mongo may not be a replica set |
| 11 | No new npm packages; reuse Yes Parking's `node_modules` via a dev workspace | Integration needs no `npm install` |
| 12 | Token cached in memory per process (no Redis) | Simple, sufficient; fewer moving parts |
| 13 | Refunds out of scope for v1 | Requirement |

---

## 2. Engineering standards (apply to every phase)

### 2.1 Code style — match Yes Parking

| Topic | Rule |
|---|---|
| Classes | `class X { public static async method() }` + `export default X` |
| Routes | `const router = Router(); ... export { router as XRoute };` |
| Validation | `export const XValidation = () => z.object({...})` |
| Models | `export interface IX extends Document`, `new Schema<IX>({...}, { timestamps: true })`, `export const X = model<IX>("X", schema)`; enums as const string arrays |
| Responses | `sendApiResponse(res, { success, status, message, data, errors })` |
| Errors | throw `CustomValidationError(translate(existingKey))`; unknown → `translate("validationError.common.faild")` |
| Imports | relative paths exactly as Yes Parking (`../../../models/Payment`) so files work unchanged after copy |
| Formatting | 2-space indent, double quotes, semicolons (as `OnlinePaymentService.ts`) |
| Docs | JSDoc block on every public method (as existing services) |
| Naming | Files/classes `Bkash*`; routes kebab-case; DB fields camelCase |

### 2.2 Quality rules — stricter than existing code

1. Every promise is `await`ed. No floating promises.
2. No empty `catch`. Every `catch` either rethrows, responds, or logs with context.
3. No `console.log` — use `logger` from `lib/logger`.
4. No `any` in new types except where wrapping existing untyped APIs; gateway responses get explicit interfaces.
5. Status changes only via atomic `findOneAndUpdate` with the expected current status in the filter.
6. Secrets (`appSecret`, `password`, `id_token`, `refresh_token`) never logged, stored, or returned.
7. Money: amounts computed server-side; sent to bKash as `amount.toFixed(2)`; compared with tolerance-free string/number equality after normalising to 2 decimals.
8. Every log line carries `invoiceNumber` and/or `bkashPaymentId`.
9. Functions small and single-purpose; no method > ~60 lines.
10. No magic numbers — timings live in `config/bkash.ts`.

### 2.3 Definition of Done (every phase)

- [ ] Code matches §2.1 and §2.2
- [ ] Type-check passes in the dev workspace (`tsc --noEmit`)
- [ ] Phase acceptance criteria met and demonstrated
- [ ] This document updated (tracker, findings, any decision)
- [ ] Developer reviewed and approved

---

## Phase 0 — Workspace & standards

### Goal
A development setup where the module compiles and runs **against the real Yes Parking code** without modifying the real repo and without installing packages.

### Problem it solves
Module files import Yes Parking code (`../../../models/Booking`, `../../../lib/logger`, …). Those paths do not exist inside `BkashPaymentService/`, so the module cannot compile or run on its own.

### Design: overlay workspace

```mermaid
flowchart LR
    YP["yes-parking-ccc-api/<br/>(real repo — READ ONLY)"] -- "copy src/, tsconfig, package.json" --> WS
    BK["BkashPaymentService/src<br/>(our new files)"] -- "overlay (same paths)" --> WS
    NM["yes-parking-ccc-api/node_modules"] -. "link (junction), no install" .-> WS
    WS[".workspace/<br/>(generated, git-ignored)"] --> T1["tsc --noEmit"]
    WS --> T2["run server with 3 registration lines<br/>applied ONLY in workspace copy"]
    WS --> T3["sandbox script"]
```

- `.workspace/` is regenerated on every run; it is disposable and git-ignored.
- The 3 registration lines (§15 of ARCHITECTURE) are applied **only to the workspace copy**, which gives a real end-to-end test server while the real repo stays untouched.
- The real repo's `node_modules` is linked, never written to.

### Files

| File | Purpose |
|---|---|
| `scripts/workspace.ps1` | Build `.workspace/` (copy, overlay, link node_modules, apply registrations) |
| `scripts/verify.ps1` | Build workspace + `npx tsc --noEmit` |
| `.gitignore` | `.workspace/`, `.env`, `node_modules/` |
| `.env.example` | All `BKASH_*` vars + `MONGODB_URI` + `APP_URL` + `PORT`, with comments |
| `README.md` | What this folder is, how to run verify/sandbox/server |

### Tasks
- [ ] Write `workspace.ps1` (idempotent; aborts if the Yes Parking path is missing)
- [ ] Write `verify.ps1`
- [ ] Write `.gitignore`, `.env.example`, `README.md`
- [ ] Run `verify.ps1` on the **unmodified** Yes Parking copy to record the baseline (existing code must already compile; if it does not, record existing errors so they are not blamed on the module)

### Acceptance criteria
- `verify.ps1` builds the workspace and reports baseline result.
- Real repo shows no changes (`git status` in `yes-parking-ccc-api` unchanged).

---

## Phase 1 — Config + bKash gateway + sandbox script

### Goal
A clean, isolated client for bKash, proven against the sandbox. Confirm the bKash behaviours the rest of the design depends on.

### Files
| File | Purpose |
|---|---|
| `src/config/bkash.ts` | Typed config from env |
| `src/api/v2/services/BkashGatewayService.ts` | HTTP to bKash only |
| `scripts/bkash-sandbox-test.ts` | Manual end-to-end gateway test |

### 1.1 Config contract

```ts
interface IBkashConfig {
  isConfigured: boolean;        // false if any credential missing → module disabled, server keeps running
  isLive: boolean;              // process.env.BKASH_IS_LIVE === "true"
  baseUrl: string;              // sandbox or live tokenized checkout base
  appKey: string;
  appSecret: string;
  username: string;
  password: string;
  callbackUrl: string;          // `${APP_URL}/web/bkash/callback`
  timeoutMs: number;            // default 30000
  tokenRefreshBeforeMs: number; // 5 min
  claimLeaseMs: number;         // 60 s
  reuseUrlWindowMs: number;     // 2 min (double-tap protection)
  reconcileCron: string;        // "*/5 * * * *"
  reconcileMinAgeMs: number;    // 3 min
  reconcileMaxAgeMs: number;    // 24 h
  maxApplyAttempts: number;     // 10
}
```

### 1.2 Gateway contract

The gateway **never throws for bKash-side problems**; it returns a typed outcome. It throws only if the module is not configured.

```ts
type GatewayOutcome<T> =
  | { outcome: "ok"; data: T; raw: object }
  | { outcome: "failed"; code: string; message: string; raw: object }   // definitive bKash rejection
  | { outcome: "unknown"; error: string; raw?: object };                // timeout / network / 5xx / unparseable

class BkashGatewayService {
  static createPayment(input: {
    amount: number; invoiceNumber: string; payerReference: string;
  }): Promise<GatewayOutcome<{ paymentID: string; bkashURL: string }>>;

  static executePayment(paymentID: string):
    Promise<GatewayOutcome<{ trxID: string; transactionStatus: string; amount: string; merchantInvoiceNumber: string }>>;

  static queryPayment(paymentID: string):
    Promise<GatewayOutcome<{ transactionStatus: string; trxID?: string; amount: string; merchantInvoiceNumber: string }>>;

  // private
  static getToken(): Promise<string>;      // cache + single-flight + refresh-before-expiry
  static grantToken(): Promise<void>;
  static refreshToken(): Promise<void>;
  static post<T>(path: string, body: object, withAuth: boolean): Promise<GatewayOutcome<T>>;
  static redact(obj: object): object;
}
```

### 1.3 Token lifecycle

```mermaid
sequenceDiagram
    participant Caller
    participant G as Gateway.getToken
    participant B as bKash
    Caller->>G: need token
    alt cached and not expiring within 5 min
        G-->>Caller: cached id_token
    else grant/refresh already in flight
        G-->>Caller: await same promise (single-flight)
    else expired or missing
        alt refresh_token available
            G->>B: POST /token/refresh
        else
            G->>B: POST /token/grant
        end
        B-->>G: id_token, refresh_token, expires_in
        G-->>Caller: new id_token
    end
    Note over Caller,G: On "invalid/expired token" response from any call:<br/>clear cache, re-grant once, retry that call once
```

### 1.4 Outcome classification

| bKash result | Outcome |
|---|---|
| HTTP 2xx, `statusCode == "0000"` | `ok` |
| HTTP 2xx, `statusCode != "0000"` (has `statusCode`/`errorCode`) | `failed` |
| Timeout, network error, HTTP 5xx, unparseable body | `unknown` |
| Token error | re-grant once, retry once, then classify |

`execute` is never retried automatically; an `unknown` execute is resolved later by `query`.

### 1.5 Sandbox script — scenarios to run and record

| # | Step | Record in §Findings |
|---|---|---|
| 1 | Grant token | `expires_in` value |
| 2 | Create payment | response fields, URL format |
| 3 | Query before paying | `transactionStatus` value for "not paid yet" |
| 4 | Open URL, pay with sandbox wallet, do NOT let callback run, then query | status value for "authorized, not executed" (if any) |
| 5 | Execute | success payload |
| 6 | Execute again | error code for "already completed" |
| 7 | Query after execute | status value for completed |
| 8 | Create, wait, query later | expiry status + how long a URL stays valid |
| 9 | Open same `bkashURL` twice | can a URL be reused (double-tap protection) |
| 10 | Cancel on bKash page | callback `status` value |

### Tasks
- [ ] `config/bkash.ts` with strict parsing and `isConfigured`
- [ ] `BkashGatewayService` per contract, axios with timeout, redaction
- [ ] `bkash-sandbox-test.ts` (interactive: prints URL, waits for Enter)
- [ ] Run scenarios 1–10 with the developer; fill §Findings
- [ ] Update ARCHITECTURE §7.4 and §8 with confirmed values

### Acceptance criteria
- Token grant, create, execute, query succeed in sandbox.
- No secret appears in any console output or log.
- §Findings complete; any design assumption that proved wrong is fixed in ARCHITECTURE before Phase 2.

---

## Phase 2 — Data model

### Goal
The `BkashPayment` collection with correct types, indexes and atomic operations.

### Files
| File | Purpose |
|---|---|
| `src/models/BkashPayment.ts` | Schema, interface, indexes |

### 2.1 Entity relationships

```mermaid
erDiagram
    USER ||--o{ BOOKING : owns
    BOOKING ||--o{ PAYMENT : has
    PAYMENT ||--o| BKASH_PAYMENT : "gateway record (bKash only)"
    BOOKING ||--o{ BKASH_PAYMENT : has
    USER ||--o{ BKASH_PAYMENT : pays

    PAYMENT {
      ObjectId _id
      ObjectId user
      ObjectId booking
      string transactionId "existing generator"
      string paymentType "Advance|Extension|Due Payment"
      string paymentMethod "Bkash"
      number amount
      number discountAmount
      string paymentStatus "Initiated|Completed|Failed|Cancelled"
      object paymentLog
    }
    BKASH_PAYMENT {
      ObjectId _id
      ObjectId payment FK
      ObjectId booking FK
      ObjectId user FK
      string paymentType
      string invoiceNumber UK "= Payment.transactionId"
      number amount
      string bkashPaymentId UK "sparse"
      string bkashURL
      string trxId UK "sparse"
      string status "Initiated|Processing|Completed|Failed|Cancelled|Expired"
      date lockedUntil
      boolean bookingApplied
      number applyAttempts
      string applyError
      boolean needsManualReview
      string reviewReason
      array logs
      date createdAt
      date updatedAt
    }
```

`PAYMENT`, `BOOKING`, `USER` are existing and **unchanged**.

### 2.2 Schema specification

```ts
export const bkashPaymentStatus = ["Initiated", "Processing", "Completed", "Failed", "Cancelled", "Expired"] as const;
export const bkashReviewReason  = ["BOOKING_STATE_CHANGED", "DUPLICATE", "AMOUNT_MISMATCH", "APPLY_FAILED"] as const;
export const bkashPaymentType   = ["Advance Payment", "Extension Payment", "Due Payment"] as const; // same strings as Payment

export interface IBkashLog { step: string; at: Date; request?: object; response?: object; error?: string; }

export interface IBkashPayment extends Document {
  payment: Types.ObjectId;
  booking: Types.ObjectId;
  user: Types.ObjectId;
  paymentType: string;
  invoiceNumber: string;
  amount: number;
  bkashPaymentId?: string;
  bkashURL?: string;
  trxId?: string;
  status: string;
  lockedUntil?: Date;
  bookingApplied: boolean;
  applyAttempts: number;
  applyError?: string;
  needsManualReview: boolean;
  reviewReason?: string;
  logs: IBkashLog[];
}
```

| Field rules | |
|---|---|
| required | `payment`, `booking`, `user`, `paymentType`, `invoiceNumber`, `amount`, `status` |
| defaults | `status: "Initiated"`, `bookingApplied: false`, `applyAttempts: 0`, `needsManualReview: false`, `logs: []` |
| `amount` | `min: 0.01` |

### 2.3 Indexes

| Index | Purpose |
|---|---|
| `{ invoiceNumber: 1 }` unique | one gateway record per Payment |
| `{ bkashPaymentId: 1 }` unique, sparse | callback lookup; no duplicates |
| `{ trxId: 1 }` unique, sparse | a bKash transaction can complete only one record |
| `{ status: 1, createdAt: 1 }` | reconcile scan |
| `{ status: 1, bookingApplied: 1 }` | apply-retry scan |
| `{ booking: 1, paymentType: 1, status: 1 }` | double-tap + duplicate checks |
| `{ needsManualReview: 1 }` | operations query |

### 2.4 Atomic operations (implemented in the service, Phase 3–5)

| Operation | Filter | Update |
|---|---|---|
| Claim | `_id`, `status ∈ {Initiated}` **or** (`status: Processing`, `lockedUntil < now`) | `status: Processing`, `lockedUntil: now + lease` |
| Release (still unknown) | `_id`, `status: Processing` | `lockedUntil: now` |
| Complete | `_id`, `status: Processing` | `status: Completed`, `trxId`, `$unset lockedUntil` |
| Fail / Cancel / Expire | `_id`, `status ∈ {Initiated, Processing}` | terminal status |
| Append log | `_id` | `$push: { logs: { $each: [log], $slice: -50 } }` (bounded) |

### Tasks
- [ ] Model file per §2.2–2.3
- [ ] Verify indexes are created on startup in workspace DB (`getIndexes()`)
- [ ] Type-check

### Acceptance criteria
- Inserting two records with the same `invoiceNumber` or `trxId` fails.
- Indexes present in test DB.

---

## Phase 3 — Start-payment flows + app endpoints

### Goal
The three app endpoints that start a bKash payment, with the same validation rules as the existing SSLCommerz methods.

### Files
| File | Purpose |
|---|---|
| `src/api/v2/validations/BkashValidation.ts` | zod schemas |
| `src/api/v2/services/BkashPaymentService.ts` | init methods (+ later phases) |
| `src/api/v2/controllers/BkashController.ts` | endpoints |
| `src/api/v2/routes/BkashRoute.ts` | routes |

### 3.1 Routes

```ts
router.put("/bookings/:bookingId/advance-payment",    AuthenticateToken, BkashController.advancePayment);
router.put("/bookings/:bookingId/extend-payment",     AuthenticateToken, BkashController.extendPayment);
router.put("/bookings/:bookingId/extend-due-payment", AuthenticateToken, BkashController.duePayment);
export { router as BkashRoute };   // mounted at /api/v2/bkash
```

### 3.2 Validation

| Endpoint | Schema |
|---|---|
| advance | `{ bookingId: string(24 hex), promocode?: string }` |
| extend | `{ bookingId: string(24 hex), package: string(24 hex) }` |
| due | `{ bookingId: string(24 hex) }` |

### 3.3 Service API

```ts
class BkashPaymentService {
  static initAdvancePayment(userId: string, bookingId: string, promocode?: string): Promise<InitResult>;
  static initExtendPayment(userId: string, bookingId: string, packageId: string): Promise<InitResult>;
  static initDuePayment(userId: string, bookingId: string): Promise<InitResult>;

  // shared, private
  static startGatewayPayment(ctx: StartContext): Promise<InitResult>;
  static findReusablePayment(bookingId, paymentType): Promise<IBkashPayment | null>;
}

type InitResult =
  | { redirect: "paymentGateway"; redirectGatewayURL: string }
  | { redirect: "bookingDetails"; booking: object };          // 100% promo only

interface StartContext {
  userId: string; booking: IBooking; user: IUser;
  paymentType: string; amount: number; discountAmount?: number; promoCode?: string;
}
```

### 3.4 Per-type rules (copied from existing code — source named in a comment)

```mermaid
flowchart TD
    A[initAdvancePayment] --> A1{"Booking _id, user, status Booked?"}
    A1 -->|no| E1[common.notFound]
    A1 -->|yes| A2{promocode?}
    A2 -->|yes| A3["PromoCodeService.applyPromocode (read-only)"]
    A3 --> A4{discount == 100%?}
    A4 -->|yes| A5["Payment Completed amount 0 + checkinByUser<br/>→ bookingDetails"]
    A4 -->|no| A6[amount = package.price − discount]
    A2 -->|no| A6
    A6 --> S[startGatewayPayment]

    X[initExtendPayment] --> X1{"Booking user, status Checkin,<br/>package.durationType Minute?"}
    X1 -->|no| E2[notFound / extendNotPossible]
    X1 -->|yes| X2{"Package exists, same category, Minute?"}
    X2 -->|no| E3[invalidPackage / vehicleTypeAndPackageMismatch]
    X2 -->|yes| X3["set booking.requestedExtendPackage (atomic update)"]
    X3 --> S

    D[initDuePayment] --> D1{"Booking user, hasDue, dueAmount > 0?"}
    D1 -->|no| E4[common.notFound]
    D1 -->|yes| S
```

| Type | Source of copied rules |
|---|---|
| Advance | `api/v2/services/OnlinePaymentService.initAdvanceParkingPayment` |
| Extension | `api/v2/services/BookingService.initiateExtendRequestByUser` |
| Due | `api/v2/services/OnlinePaymentService.initDuePayment` |

### 3.5 `startGatewayPayment` — ordered writes with compensation

```mermaid
sequenceDiagram
    participant S as BkashPaymentService
    participant DB as MongoDB
    participant G as Gateway
    S->>DB: findReusablePayment(booking, type) — Initiated, has bkashURL, < 2 min
    alt reusable found
        S-->>S: return existing bkashURL
    else
        S->>DB: 1. Payment.create (Initiated, Bkash, transactionId)
        S->>DB: 2. BkashPayment.create (Initiated, invoiceNumber = transactionId)
        Note over S,DB: if 2 fails → Payment → Failed
        S->>G: 3. createPayment(amount, invoiceNumber, user.mobileNumber)
        alt ok
            S->>DB: save bkashPaymentId, bkashURL, log
            S-->>S: return bkashURL
        else failed / unknown
            S->>DB: BkashPayment → Failed, Payment → Failed, log
            S-->>S: throw validationError.common.faild
        end
    end
```

Note: a `create` with outcome `unknown` is treated as failed — no money can move without the user completing the bKash page and our `execute`, so it is safe to fail it.

### 3.6 Controller pattern (same as existing)

1. Reject agents (`jwtUserType == "agent"` → `validationError.unauthorized`).
2. `zod.parse`.
3. Call service.
4. `sendApiResponse(res, { success: true, message: translate("common.successful"), data })`.
5. `catch` → `{ success: false, status: 400, message: error.issues ? translate("validationError.common") : error.message, errors: error.issues }`.

### Tasks
- [ ] Validation schemas
- [ ] Service: 3 init methods + `startGatewayPayment` + `findReusablePayment`
- [ ] Controller + route
- [ ] Type-check; call endpoints in workspace server against sandbox

### Acceptance criteria
- Each endpoint returns a working `bkashURL` for a valid booking.
- Invalid booking/state/owner/agent returns the same error messages as the SSLCommerz endpoints.
- Double tap within 2 min returns the same URL (if sandbox confirmed reuse in Phase 1).
- 100% promo checks in without contacting bKash.
- Gateway failure leaves `Payment` and `BkashPayment` both `Failed`.

---

## Phase 4 — Callback, finalize, booking action, result pages

### Goal
Turn a bKash redirect into a confirmed, verified, exactly-once payment and the correct booking update.

### Files
| File | Purpose |
|---|---|
| `src/api/v2/services/BkashPaymentService.ts` | `handleCallback`, `processPayment`, `finalize`, `applyBookingAction` |
| `src/web/controllers/BkashWebController.ts` | callback + result pages |
| `src/web/routes/BkashWebRoute.ts` | `/web/bkash/*` |
| `src/web/views/bkashPaymentPending.ejs` | pending page |

### 4.1 Web routes

```ts
router.get("/callback",               BkashWebController.callback);
router.get("/success/:transactionId", BkashWebController.success);
router.get("/failed/:transactionId",  BkashWebController.failed);
router.get("/cancel/:transactionId",  BkashWebController.cancel);
router.get("/pending/:transactionId", BkashWebController.pending);
export { router as BkashWebRoute };   // mounted at /web/bkash
```

Result pages only render (`paymentSuccess`, `paymentFailed`, `paymentCancel`, `bkashPaymentPending` with `{ pageTitle: "Yes Parking" }`); they never change data. The callback controller always responds (redirect), even on error → failed page.

### 4.2 Service API

```ts
static handleCallback(paymentID: string, status: string):
  Promise<{ result: "success" | "failed" | "cancel" | "pending"; transactionId: string }>;

static processPayment(record: IBkashPayment): Promise<"success" | "failed" | "pending">; // shared with cron
static finalize(record, data: { trxID; amount; merchantInvoiceNumber }, raw): Promise<void>;
static applyBookingAction(record: IBkashPayment): Promise<void>;
```

### 4.3 `processPayment` (claimed record) — shared by callback and cron

```mermaid
flowchart TD
    P[claimed record] --> E[execute]
    E -->|ok + Completed| V{amount & invoice match?}
    E -->|failed: already completed| Q[query]
    E -->|failed: other| F[Failed]
    E -->|unknown| Q
    Q -->|Completed| V
    Q -->|definitive fail/expired| F
    Q -->|unknown / still initiated| R[release lease → pending]
    V -->|yes| C[Completed + Payment Completed] --> AB[applyBookingAction]
    V -->|no| M[Completed + needsManualReview AMOUNT_MISMATCH]
```

### 4.4 `applyBookingAction` decision

```mermaid
flowchart TD
    S[start] --> D{"Another BkashPayment for same booking+type<br/>already bookingApplied?"}
    D -->|yes| DUP[needsManualReview DUPLICATE]
    D -->|no| T{paymentType}
    T -->|Advance| A{booking Booked?}
    A -->|yes| A1["checkinByUser(booking.user, booking._id, payment.discountAmount)"]
    A -->|no| BSC[needsManualReview BOOKING_STATE_CHANGED]
    T -->|Extension| X{"Checkin + requestedExtendPackage<br/>+ amount matches?"}
    X -->|yes| X1["completeExtendRequest(booking)"]
    X -->|no| BSC
    T -->|Due| U{hasDue?}
    U -->|yes| U1["completeExtendDuePaymentByUser(booking)"]
    U -->|no| BSC
    A1 & X1 & U1 --> OK[bookingApplied = true]
    A1 & X1 & U1 -. throws .-> RET["applyAttempts++, applyError<br/>(cron retries)"]
```

State is checked by us **before** calling existing methods, because existing methods convert their validation errors to plain `Error` (we cannot distinguish "invalid state" from "temporary failure" after the fact).

### Tasks
- [ ] Service methods §4.2–4.4
- [ ] Web controller + routes + pending view
- [ ] Type-check; run full sandbox flows for all 3 types in workspace server

### Acceptance criteria
- Success for each payment type updates the booking exactly like SSLCommerz does.
- Cancel / failure land on the right page with correct statuses.
- Hitting the callback URL twice applies the booking action once.
- Tampered `status=success` on an unpaid payment does not complete it.
- Callback never hangs, even for unknown `paymentID`.

---

## Phase 5 — Reconcile cron

### Goal
Guarantee every bKash payment reaches a terminal state and every completed payment is applied, even when the callback never ran.

### Files
| File | Purpose |
|---|---|
| `src/utils/BkashReconcileUtils.ts` | `CronJob` (same style as `BookingAutoCompleteUtils`) |
| `src/api/v2/services/BkashPaymentService.ts` | `reconcilePending()`, `retryUnapplied()`, `expireStale()` |

### 5.1 Jobs (one cron tick runs all three, sequentially)

| Job | Selects | Action |
|---|---|---|
| `reconcilePending` | `Initiated` with `bkashPaymentId`, or `Processing` with expired lease; age 3 min – 24 h; batch 50 | claim → `processPayment` |
| `expireStale` | `Initiated`/`Processing` older than 24 h, or `Initiated` without `bkashPaymentId` older than 10 min (orphans) | → `Expired`, Payment → `Failed` |
| `retryUnapplied` | `Completed`, `bookingApplied: false`, `needsManualReview: false`; batch 50 | `applyBookingAction`; after `maxApplyAttempts` → `needsManualReview: APPLY_FAILED` |

### 5.2 Safety
- Each record handled in its own try/catch — one bad record never stops the batch.
- Whole tick wrapped in try/catch + `logger.error`.
- A tick that is still running when the next fires is skipped (in-process `isRunning` flag); cross-instance safety comes from the atomic claim.
- Summary log per tick: counts processed / completed / failed / still pending / flagged.

### Tasks
- [ ] Service methods
- [ ] Cron file
- [ ] Simulate: pay then close the browser before callback → cron completes it

### Acceptance criteria
- Closed-browser scenario completes within one cron cycle after the 3-min minimum age.
- Orphan records expire.
- Two workspace server instances running together never double-apply.

---

## Phase 6 — End-to-end verification + hand-over

### Goal
Prove the full module against the scenario matrix and package it for integration.

### Tasks
- [ ] `verify.ps1` passes
- [ ] Run the 12 scenarios in ARCHITECTURE §14 in the workspace server; record results below
- [ ] Confirm real repo untouched (`git status` clean for our changes)
- [ ] Write `INTEGRATION.md` (copy map, 3 registration lines, env vars, app-team contract, go-live checklist)
- [ ] Final review of all files against §2 standards
- [ ] Update tracker to ✅

### Scenario results

| # | Scenario | Result | Notes |
|---|---|---|---|
| 1 | Advance success | | |
| 2 | Extension success | | |
| 3 | Due success | | |
| 4 | Cancel on bKash page | | |
| 5 | Insufficient balance / wrong PIN | | |
| 6 | Close WebView after PIN | | |
| 7 | Same callback twice | | |
| 8 | Two payments for one booking | | |
| 9 | Execute timeout (simulated) | | |
| 10 | Booking auto-cancelled mid-payment | | |
| 11 | 100% promo | | |
| 12 | bKash env missing | | |

---

## Findings (filled during implementation)

### Phase 0 — baseline
- Existing project type-check result: _pending_

### Phase 1 — sandbox behaviour
| Question | Answer |
|---|---|
| Token `expires_in` | _pending_ |
| Query status before payment | _pending_ |
| Status "authorized, not executed" exists? | _pending_ |
| Error code for execute on already-completed | _pending_ |
| URL validity window | _pending_ |
| Can a `bkashURL` be reopened? | _pending_ |
| Callback `status` values | _pending_ |

---

## Prerequisites from the developer

| Needed before | Item |
|---|---|
| Phase 0 | Confirm Yes Parking path `E:\Office\YesParking\yes-parking-ccc-api` and that its `node_modules` is installed |
| Phase 1 | `BkashPaymentService/.env` with sandbox `BKASH_APP_KEY`, `BKASH_APP_SECRET`, `BKASH_USERNAME`, `BKASH_PASSWORD` (never pasted in chat) |
| Phase 3 | `MONGODB_URI` pointing to a **test** database with at least one user, parking space and booking (can be seeded with existing `npm run seed` in the workspace) |
| Phase 6 | App team aware of 3 endpoints + 4 result URLs |
