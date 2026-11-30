# bKash payment — flow diagrams

Plain-language view of how a bKash payment moves through Yes Parking. Detailed technical diagrams (state machine, sequence per component) are kept in the internal design notes.

Diagrams use Mermaid: they render on GitHub and in VS Code's Markdown preview (with a Mermaid extension).

---

## 1. Big picture — who talks to whom

```mermaid
flowchart LR
    App["📱 Yes Parking app"]
    API["Yes Parking API<br/>(with bKash module)"]
    DB[("MongoDB")]
    BK["bKash<br/>Tokenized Checkout v2"]
    WV["App WebView<br/>(bKash payment page)"]

    App -- "1 · user picks bKash<br/>PUT /api/v2/bkash/..." --> API
    API -- "2 · create payment" --> BK
    BK -- "3 · bkashURL" --> API
    API -- "4 · redirectGatewayURL" --> App
    App -- "5 · opens URL" --> WV
    WV -- "6 · wallet number, OTP, PIN" --> BK
    BK -- "7 · redirect to callback<br/>/web/bkash/callback" --> API
    API -- "8 · execute / query<br/>(the only proof of payment)" --> BK
    API -- "9 · result page<br/>success / failed / cancel / pending" --> WV
    API <--> DB
```

The app never talks to bKash's API directly, and the server never trusts the browser's `status=success`: payment is confirmed only by the server's own `execute` / `query` call to bKash.

---

## 2. Successful payment, step by step

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant A as App
    participant S as Yes Parking API
    participant B as bKash
    U->>A: Tap "Pay with bKash"
    A->>S: PUT /api/v2/bkash/bookings/:id/advance-payment (JWT)
    S->>S: Check booking belongs to user and is in the right state,<br/>compute amount on the server
    S->>B: Create payment (amount, invoice, callback URL)
    B-->>S: paymentID + bkashURL
    S-->>A: redirectGatewayURL
    A->>B: Open bKash page in WebView
    U->>B: Wallet number, OTP, PIN
    B->>S: Browser redirect: /web/bkash/callback?paymentID&status=success
    S->>B: Execute payment
    B-->>S: Completed + trxID
    S->>S: Verify amount + invoice, save payment,<br/>update booking (check-in / extend / clear due)
    S-->>A: Redirect WebView to /web/bkash/success/:id
    A->>U: Close WebView, show updated booking
```

The same flow serves the three payment types; only step 2 (endpoint) and step 12 (booking update) differ:

| Payment type | Endpoint | Booking update on success |
|---|---|---|
| Advance | `.../advance-payment` | booking `Booked` → `Checkin` |
| Extension | `.../extend-payment` | extra time added, new expected checkout |
| Due | `.../extend-due-payment` | `hasDue` cleared |

Advance with a 100 % promo code skips bKash entirely: the booking is checked in at step 3 and the app gets `redirect: "bookingDetails"`.

---

## 3. When something goes wrong

```mermaid
flowchart TD
    Start(["User is on the bKash page"]) --> What{"What happens?"}
    What -->|"Taps Cancel"| C["bKash → callback status=cancel"] --> CP["Payment Cancelled<br/>→ cancel page"]
    What -->|"Wrong PIN / no balance"| F["bKash → callback status=failure"] --> FP["Payment Failed<br/>→ failed page"]
    What -->|"Closes the app before<br/>bKash redirects back"| X["No callback → server never sends execute<br/>→ bKash does not take the money"] --> EX["Cron marks it Expired<br/>(user can simply pay again)"]
    What -->|"Pays, but execute answer is slow<br/>or unclear (timeout)"| P["Pending page:<br/>'do not pay again'"] --> CR["Reconcile cron (every 5 min)<br/>asks bKash: query payment"]
    CR -->|"bKash: Completed"| OK["Payment Completed,<br/>booking updated"]
    CR -->|"still unclear after 3 days"| MR2["Flagged for manual review"]
    What -->|"Pays, but booking changed meanwhile<br/>(e.g. auto-cancelled)"| MR["Payment Completed,<br/>flagged for manual review (refund)"]
    What -->|"Double tap / same request again<br/>within 2 min"| D["Same bKash URL returned,<br/>no second payment created"]
```

Money safety rules behind this diagram:

- A payment is marked paid **only** after bKash's `execute` or `query` says `Completed`, and the amount and invoice match.
- In Tokenized Checkout the money moves only when **our server** calls `execute`, which happens only after bKash redirects back with `status=success`. No callback → no execute → no charge.
- bKash allows exactly one `execute` per payment; the server sends it at most once.
- Every record is claimed atomically, so a callback and the cron (or two servers) can never process the same payment twice.

---

## 4. Payment status lifecycle

```mermaid
stateDiagram-v2
    direction LR
    [*] --> Initiated: bKash payment created
    [*] --> Failed: bKash refused to create
    Initiated --> Processing: callback success / cron picks it up
    Initiated --> Cancelled: user cancelled
    Initiated --> Failed: payment failed
    Initiated --> Expired: never approved (24 h)
    Processing --> Completed: bKash confirms
    Processing --> Failed: bKash says failed
    Processing --> Processing: answer unclear, cron retries
    Completed --> [*]
    Cancelled --> [*]
    Failed --> [*]
    Expired --> [*]
```

`Completed` + booking not yet updated is tracked separately (`bookingApplied: false`); the cron retries up to 10 times, then flags it for manual review.

---

## 5. Integration — how the module joins Yes Parking

```mermaid
flowchart LR
    subgraph BK["BkashPaymentService/"]
        SRC["src/ (15 new files)"]
        DOC["docs/, scripts/, postman/<br/>(reference only)"]
    end
    subgraph YP["yes-parking-ccc-api/"]
        YSRC["src/"]
        R1["src/api/v2/routes/index.ts<br/>+ router.use('/bkash', BkashRoute)"]
        R2["src/web/routes/index.ts<br/>+ router.use('/bkash', BkashWebRoute)"]
        R3["src/index.ts<br/>+ import './utils/BkashReconcileUtils'"]
        ENV[".env<br/>+ BKASH_* credentials"]
    end
    SRC -- "copy (no file overwritten)" --> YSRC
    YSRC --> R1 & R2 & R3
    R1 & R2 & R3 --> ENV --> RUN["npx tsc · npm run copy-views · restart"]
```

Step-by-step: [../INTEGRATION.md](../INTEGRATION.md).

---

## 6. From merchant account to go-live

```mermaid
flowchart TD
    M["bKash merchant account approved"] --> CRED["bKash gives: app key, app secret,<br/>username, password"]
    CRED --> CB["Register callback domain with bKash<br/>(the APP_URL host, https)<br/>— fixes error 2049"]
    CB --> SB["Sandbox: put credentials in .env,<br/>BKASH_IS_LIVE=false"]
    SB --> T1["Test once per type: Advance, Extension, Due<br/>+ cancel, wrong PIN, close-app cases<br/>(docs/API_TEST_GUIDE.md)"]
    T1 --> OKQ{"All pass?"}
    OKQ -->|"no"| FIX["Fix, re-test"] --> T1
    OKQ -->|"yes"| LIVE["Get from bKash: live base URL,<br/>live credentials, server IP whitelist, UAT sign-off"]
    LIVE --> CFG["Fill BASE_URL.live in src/config/bkash.ts,<br/>live credentials in .env, BKASH_IS_LIVE=true"]
    CFG --> REAL["One real low-value payment per type"]
    REAL --> GO(["Go live — app team enables bKash option"])
```

Items only bKash can provide are listed in [../INTEGRATION.md](../INTEGRATION.md) §0 and §9.
