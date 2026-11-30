# bKash Payment — API Test Guide

How to test the bKash payment module by hand (Postman / browser), and what result to expect in each case.

> **Status (2026-11-28):** bKash sandbox rejects our callback URL (`2049 Invalid Merchant Callback URL`).
> Until bKash registers the callback URL for this merchant, a real payment cannot be created, so only the
> cases marked **Now** in §6 can be tested. Everything else is ready and covered by automated tests with a
> stubbed bKash (97 tests, `scripts\test.ps1`).

## 0. Quick start (local)

Needs Docker Desktop running and `npm install` done in `yes-parking-ccc-api`.

```powershell
cd E:\Office\YesParking\BkashPaymentService
powershell -ExecutionPolicy Bypass -File scripts\start-server.ps1   # window 1: server on http://localhost:3000 (Ctrl+C stops)
powershell -ExecutionPolicy Bypass -File scripts\seed.ps1           # window 2: test user + 3 bookings + Postman environment
```

In Postman import `postman\bkash.postman_collection.json` and `postman\bkash-local.postman_environment.json`, select the "bKash local" environment, run the requests. Run `seed.ps1` again for fresh bookings.

---

## 1. Basics

| Item | Value |
|---|---|
| Base URL | `{APP_URL}` (local: `http://localhost:3000`) |
| App APIs | `/api/v2/bkash/...` — need a **user** JWT |
| Browser pages | `/web/bkash/...` — public, opened by bKash / the WebView |
| Auth header | `Authorization: Bearer <accessToken>` |
| Language | optional `Accept-Language: bn` for Bangla messages (default `en`) |

**Getting a token:** `POST /api/v1/auth/login` with a normal user:

```json
{ "mobileNumber": "17XXXXXXXX", "password": "...", "deviceType": "android", "deviceKey": "test" }
```

Use the access token from `data` in the response.

**Response format (all app APIs).** Same envelope as the existing SSLCommerz APIs. **The HTTP status is always 200**; check `success` and the `status` field in the body:

```json
{ "success": true|false, "status": 400, "message": "...", "data": { }, "errors": [ ] }
```

---

## 2. App APIs

The app calls one of these **instead of** the matching SSLCommerz API when the user picks bKash.

| # | Method & path | Body | Replaces SSLCommerz API |
|---|---|---|---|
| A1 | `PUT /api/v2/bkash/bookings/:bookingId/advance-payment` | `{ "promocode": "CODE" }` (optional) | `PUT /api/v2/bookings/:bookingId/advance-payment` |
| A2 | `PUT /api/v2/bkash/bookings/:bookingId/extend-payment` | `{ "package": "<packageId>" }` | `PUT /api/v2/bookings/:bookingId/extend-payment` |
| A3 | `PUT /api/v2/bkash/bookings/:bookingId/extend-due-payment` | — | `PUT /api/v2/bookings/:bookingId/extend-due-payment-user` |

The amount is always computed by the server. Any `amount` sent by the app is ignored.

### 2.1 Success responses

Normal case: the app opens `redirectGatewayURL` in the WebView (the bKash payment page):

```json
{
  "success": true,
  "message": "Successful.",
  "data": { "redirect": "paymentGateway", "redirectGatewayURL": "https://sandbox.payment.bkash.com/?paymentId=..." }
}
```

A1 with a **100 % promo code**: no payment needed, the booking is checked in directly:

```json
{ "success": true, "message": "Successful.", "data": { "redirect": "bookingDetails", "booking": { } } }
```

### 2.2 Preconditions (same rules as SSLCommerz)

| API | Booking must be | Amount charged |
|---|---|---|
| A1 Advance | the user's own booking, `bookingStatus = Booked` | package price − promo discount |
| A2 Extension | own booking, `Checkin`, booked package is a minute package; selected package: same parking space, same vehicle type, minute package | selected package price |
| A3 Due | own booking, `hasDue = true`, `dueAmount > 0` | `dueAmount` |

### 2.3 Error cases

| # | Case | `status` | `message` |
|---|---|---|---|
| E1 | No / invalid token | 401 | `Invalid Token` |
| E2 | Agent token | 400 | `Unauthorized request` |
| E3 | `bookingId` not a valid id (e.g. `abc`) | 400 | `Validation error. Please check your input` (+ `errors`) |
| E4 | `promocode` / `package` sent as an object (`{"$gt": ""}`) | 400 | `Validation error. Please check your input` |
| E5 | Booking of another user / wrong state / no due | 400 | `No records found.` |
| E6 | Invalid or expired promo code | 400 | `Invalid Promocode` |
| E7 | A2: package not found, or not a minute package | 400 | `Invalid Package` |
| E8 | A2: package for another vehicle type | 400 | `The duration of the package you selected is not a match for the vehicle/shop` |
| E9 | A2: booking was not a minute package | 400 | `Parking extensions are not available. Please make a new booking and park again` |
| E10 | bKash rejects or does not answer (incl. today's `2049`) | 400 | `Operation failed.` (details only in server logs) |
| E11 | Same request again within 2 minutes (double tap) | — | same `redirectGatewayURL` as the first call, no second bKash payment |

---

## 3. Browser pages (WebView)

bKash sends the browser to the callback after the payment page; the server then redirects to a result page. **The app must watch the WebView URL for these four result paths** (same technique as today's `/web/pymnt/*`):

| Result URL | Meaning | What the app should do |
|---|---|---|
| `/web/bkash/success/:transactionId` | paid **and** booking updated | close WebView, refresh booking |
| `/web/bkash/failed/:transactionId` | not paid | close WebView, show failure |
| `/web/bkash/cancel/:transactionId` | user cancelled | close WebView |
| `/web/bkash/pending/:transactionId` | being confirmed (or paid but needs a manual check) | close WebView, tell the user not to pay again, refresh booking after a few minutes |

`GET /web/bkash/callback?paymentID=...&status=success|failure|cancel` is called by bKash itself; never by the app. It always answers with a redirect (HTTP 302) to one of the pages above.

| Callback situation | Redirect |
|---|---|
| `status=success`, bKash confirms payment, booking updated | `/web/bkash/success/<invoice>` |
| `status=success`, bKash confirms payment, booking could not be updated (e.g. booking auto-cancelled meanwhile) | `/web/bkash/pending/<invoice>` (flagged for manual review) |
| `status=success`, bKash does not confirm (forged or unpaid) | `/web/bkash/failed/<invoice>` |
| `status=success`, bKash answer unclear (timeout) | `/web/bkash/pending/<invoice>` (cron finishes it) |
| `status=cancel` | `/web/bkash/cancel/<invoice>` |
| `status=failure` | `/web/bkash/failed/<invoice>` |
| Same callback opened again | page for the current state; nothing is processed twice |
| Missing / malformed parameters, unknown `paymentID` | `/web/bkash/failed/unknown` (no data changed) |

---

## 4. End-to-end test scenarios (after the callback URL is registered)

Sandbox test wallets: 01770618575, 01929918378, 01619777283, 01877722345 (OTP / PIN from bKash).
For each scenario, check the result page and the database (§5).

| # | Steps | Expected page | Expected `bkashpayments` | Expected `payments` | Expected booking |
|---|---|---|---|---|---|
| S1 | A1 → open URL → pay | success | `Completed`, `trxId` set, `bookingApplied: true` | `Completed`, `paymentMethod: Bkash` | `Checkin`, `checkinAt` set |
| S2 | A1 with a partial promo → pay | success | as S1, amount = price − discount | `discountAmount` set | `Checkin` |
| S3 | A1 with a 100 % promo | (no bKash page) | none | `Completed`, amount 0 | `Checkin` |
| S4 | A2 → pay | success | `Completed`, `extendPackage` set | `Completed`, `Extension Payment` | new entry in `parkingCharges.extendedParkingCharge`, later `expectedCheckoutTime` |
| S5 | A3 → pay | success | `Completed` | `Completed`, `Due Payment` | `hasDue: false`, `dueAmount: 0` |
| S6 | A1 → open URL → press cancel on bKash | cancel | `Cancelled` | `Cancelled` | unchanged |
| S7 | A1 → wrong PIN / OTP until bKash fails | failed | `Failed` | `Failed` | unchanged |
| S8 | A1 → enter PIN → **close the WebView before bKash redirects back** | — | stays `Initiated`, then `Expired` (by cron, 24 h) — no execute was sent, so bKash took no money | `Failed` | unchanged (user can pay again) |
| S9 | A1 twice within 2 min | — | one record, same URL | one `Initiated` row | — |
| S10 | After S1, open the same callback URL again | success | unchanged (logs show one `finalize`, one `apply`) | unchanged | unchanged |
| S11 | A1 → open `/web/bkash/callback?paymentID=<id>&status=success` **without paying** | failed | `Failed` (bKash did not confirm) | `Failed` | unchanged |
| S12 | A1 → do nothing for 24 h | — | `Expired` (by cron) | `Failed` | unchanged |

Also record, for Phase 6: the bKash `query` `transactionStatus` seen in S8 (expected `Initiated`, per the v2 docs). If bKash shows money taken in S8, stop and report it: the design assumes money moves only on our `execute`.

---

## 5. Where to look in the database

| Collection | Field | Values |
|---|---|---|
| `bkashpayments` | `status` | `Initiated` → `Processing` → `Completed` / `Failed` / `Cancelled` / `Expired` |
| | `bookingApplied` | `true` once the booking was updated |
| | `needsManualReview` + `reviewReason` | money taken but not applied: `BOOKING_STATE_CHANGED`, `DUPLICATE`, `AMOUNT_MISMATCH`, `APPLY_FAILED`, `PAID_AFTER_CLOSE`, `UNRESOLVED` |
| | `logs` | every bKash step (`create`, `execute`, `query`, `finalize`, `apply`), secrets removed |
| `payments` | `paymentStatus` | `Initiated` / `Completed` / `Failed` / `Cancelled` (same as SSLCommerz) |
| | `transactionId` | = `bkashpayments.invoiceNumber` = the id in the result page URL |

Any record with `needsManualReview: true` means the customer paid and someone must check the booking or refund manually.

---

## 6. What can be tested now vs later

| Test | Now | After callback URL registration |
|---|---|---|
| bKash token (`scripts\sandbox.ps1 token`) | ✅ works | ✅ |
| E1–E9 error cases | ✅ | ✅ |
| E10 (`Operation failed.`; `payments` + `bkashpayments` both `Failed`) | ✅ (this is today's real result of every A1–A3 call) | only on real bKash errors |
| E11, A1–A3 success responses | ❌ | ✅ |
| Result pages render (`/web/bkash/success/x` etc.) | ✅ | ✅ |
| Callback with bad parameters → `/web/bkash/failed/unknown` | ✅ | ✅ |
| S1–S12 | ❌ | ✅ |

Sandbox tool (direct bKash calls, redacted output; needs the Docker test DB running):

```powershell
powershell -ExecutionPolicy Bypass -File scripts\sandbox.ps1 token              # expected: outcome ok
powershell -ExecutionPolicy Bypass -File scripts\sandbox.ps1 create 10          # today: failed 2049; later: prints the bKash URL
powershell -ExecutionPolicy Bypass -File scripts\sandbox.ps1 query <paymentID>
powershell -ExecutionPolicy Bypass -File scripts\sandbox.ps1 execute <paymentID>
```

bKash allows only **2 token calls per hour**; the module shares one token, but avoid restarting many processes in a short time.
