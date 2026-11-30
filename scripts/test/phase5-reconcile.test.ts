/**
 * Phase 5 - reconcile cron logic (threats P5-T1..T9). Calls BkashPaymentService.reconcile() directly;
 * the cron file itself is not imported (it would start a real schedule). bKash is stubbed.
 */
import { before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import { Payment } from "../../src/models/Payment";
import { Booking, IBooking } from "../../src/models/Booking";
import { IUser } from "../../src/models/User";
import { BkashPayment, IBkashPayment } from "../../src/models/BkashPayment";
import BkashPaymentService from "../../src/api/v2/services/BkashPaymentService";
import BookingService from "../../src/api/v2/services/BookingService";
import bkashConfig from "../../src/config/bkash";
import { connectTestDb, disconnectTestDb, exitWhenDone, test } from "./helpers";
import {
  createBooking,
  createParkingSpace,
  createUser,
  ExecuteImpl,
  okCreate,
  okExecute,
  QueryImpl,
  queryStatus,
  SpaceFixture,
  stubCheckToken,
  stubCreatePayment,
  stubExecutePayment,
  stubQueryPayment,
  unknownOutcome,
} from "./fixtures";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

let fixture: SpaceFixture;

before(async () => {
  await connectTestDb();
  fixture = await createParkingSpace();
});

after(async () => {
  await disconnectTestDb();
  exitWhenDone();
});

// ---------- helpers ----------

const startPayment = async (user: IUser, booking: IBooking): Promise<IBkashPayment> => {
  const stub = stubCreatePayment(okCreate);
  try {
    await BkashPaymentService.initAdvancePayment(String(user._id), String(booking._id));
  } finally {
    stub.restore();
  }
  const record = await BkashPayment.findOne({ booking: booking._id }).sort({ createdAt: -1 });
  assert.ok(record?.bkashPaymentId);
  return record;
};

/** A started advance payment, aged as if created `ageMs` ago (each test starts from an empty batch). */
const agedPayment = async (ageMs: number, extra: Record<string, unknown> = {}) => {
  await BkashPayment.deleteMany({});
  const user = await createUser();
  const record = await startPayment(user, await createBooking(user, fixture));
  await BkashPayment.collection.updateOne({ _id: record._id }, { $set: { createdAt: new Date(Date.now() - ageMs), ...extra } });
  return record;
};

const withGateway = async (
  impl: { execute?: ExecuteImpl; query?: QueryImpl; tokenAvailable?: boolean },
  fn: (calls: { execute: string[]; query: string[] }) => Promise<void>
) => {
  const notExpected = (name: string) => async (): Promise<never> => {
    throw new Error(`${name} must not be called`);
  };
  const execute = stubExecutePayment(impl.execute ?? notExpected("execute"));
  const query = stubQueryPayment(impl.query ?? notExpected("query"));
  const token = stubCheckToken(impl.tokenAvailable ?? true);
  try {
    await fn({ execute: execute.calls, query: query.calls });
  } finally {
    execute.restore();
    query.restore();
    token.restore();
  }
};

const reload = async (record: IBkashPayment) => {
  const fresh = await BkashPayment.findById(record._id);
  const payment = await Payment.findById(record.payment);
  const booking = await Booking.findById(record.booking);
  assert.ok(fresh && payment && booking);
  return { record: fresh, payment, booking };
};

// ---------- closed browser ----------

test("closed browser after the callback executed: query Completed -> finalized and applied, no execute", async () => {
  const record = await agedPayment(5 * MINUTE);
  await withGateway({ query: queryStatus("Completed") }, async (calls) => {
    const summary = await BkashPaymentService.reconcile();
    assert.equal(summary.reconciled.success, 1);
    assert.equal(calls.execute.length, 0);
  });
  const state = await reload(record);
  assert.equal(state.record.status, "Completed");
  assert.equal(state.record.bookingApplied, true);
  assert.equal(state.payment.paymentStatus, "Completed");
  assert.equal(state.booking.bookingStatus, "Checkin");
});

test("closed browser after success redirect seen by callback: cron executes once -> applied", async () => {
  // bKash v2 "sale" has no "Authorized" transactionStatus (docs 2026-09): execute runs only when a
  // success redirect was seen (callbackSuccessAt), never speculatively based on query status.
  const record = await agedPayment(5 * MINUTE, { callbackSuccessAt: new Date() });
  await withGateway({ query: queryStatus("Initiated"), execute: okExecute("100.00") }, async (calls) => {
    assert.equal((await BkashPaymentService.reconcile()).reconciled.success, 1);
    assert.equal(calls.execute.length, 1);
  });
  const state = await reload(record);
  assert.equal(state.record.bookingApplied, true);
  assert.ok(state.record.executeSentAt);
});

// ---------- P5-T1 / T3: user may still be paying ----------

test("P5-T1/T3: query Initiated -> no execute, record back to Initiated; a later cancel redirect still closes it", async () => {
  const record = await agedPayment(5 * MINUTE);
  await withGateway({ query: queryStatus("Initiated") }, async (calls) => {
    assert.equal((await BkashPaymentService.reconcile()).reconciled.pending, 1);
    assert.equal(calls.execute.length, 0);
  });
  let state = await reload(record);
  assert.equal(state.record.status, "Initiated");
  assert.equal(state.record.lockedUntil, undefined);
  assert.equal(state.record.executeSentAt, undefined);

  await withGateway({}, async () => {
    assert.equal((await BkashPaymentService.handleCallback(record.bkashPaymentId ?? "", "cancel")).result, "cancel");
  });
  state = await reload(record);
  assert.equal(state.record.status, "Cancelled");
  assert.equal(state.payment.paymentStatus, "Cancelled");
});

test("P5-T1: a user who pays after the cron checked still completes through the callback", async () => {
  const record = await agedPayment(5 * MINUTE);
  await withGateway({ query: queryStatus("Initiated") }, async () => {
    await BkashPaymentService.reconcile();
  });
  await withGateway({ execute: okExecute("100.00") }, async () => {
    assert.equal((await BkashPaymentService.handleCallback(record.bkashPaymentId ?? "", "success")).result, "success");
  });
  assert.equal((await reload(record)).record.bookingApplied, true);
});

test("payment younger than the minimum age is not touched", async () => {
  const record = await agedPayment(MINUTE);
  await withGateway({}, async () => {
    assert.equal((await BkashPaymentService.reconcile()).reconciled.pending, 0);
  });
  assert.equal((await reload(record)).record.status, "Initiated");
});

test("payment held by a live lease (callback running) is not touched", async () => {
  const record = await agedPayment(5 * MINUTE, { status: "Processing", lockedUntil: new Date(Date.now() + MINUTE) });
  await withGateway({}, async () => {
    await BkashPaymentService.reconcile();
  });
  assert.equal((await reload(record)).record.status, "Processing");
});

test("bKash reports Expired -> record Expired, Payment Failed (ARCHITECTURE §5.3)", async () => {
  const record = await agedPayment(5 * MINUTE);
  await withGateway({ query: queryStatus("Expired") }, async () => {
    assert.equal((await BkashPaymentService.reconcile()).reconciled.failed, 1);
  });
  const state = await reload(record);
  assert.equal(state.record.status, "Expired");
  assert.equal(state.payment.paymentStatus, "Failed");
});

test("query unclear -> stays open for the next tick", async () => {
  const record = await agedPayment(5 * MINUTE);
  await withGateway({ query: async () => unknownOutcome }, async () => {
    assert.equal((await BkashPaymentService.reconcile()).reconciled.pending, 1);
  });
  assert.equal((await reload(record)).record.status, "Initiated");
});

// ---------- P5-T4 / T5: expiry ----------

test("P5-T4: older than 24 h with no execute -> Expired without asking bKash", async () => {
  const record = await agedPayment(25 * HOUR);
  await withGateway({}, async () => {
    assert.equal((await BkashPaymentService.reconcile()).expired, 1);
  });
  const state = await reload(record);
  assert.equal(state.record.status, "Expired");
  assert.equal(state.payment.paymentStatus, "Failed");
});

test("P5-T4: older than 24 h but an execute was sent -> never expired blindly, still reconciled", async () => {
  const record = await agedPayment(25 * HOUR, { status: "Processing", executeSentAt: new Date(Date.now() - 25 * HOUR) });
  await withGateway({ query: queryStatus("Completed") }, async (calls) => {
    const summary = await BkashPaymentService.reconcile();
    assert.equal(summary.expired, 0);
    assert.equal(summary.reconciled.success, 1);
    assert.equal(calls.execute.length, 0, "execute never sent twice");
  });
  assert.equal((await reload(record)).record.status, "Completed");
});

test("P5-T4: executed payment with bKash still unclear stays open (not expired)", async () => {
  const record = await agedPayment(25 * HOUR, { status: "Processing", executeSentAt: new Date() });
  await withGateway({ query: async () => unknownOutcome }, async () => {
    assert.equal((await BkashPaymentService.reconcile()).expired, 0);
  });
  assert.equal((await reload(record)).record.status, "Processing");
});

test("P5-T5: orphan (never reached bKash) older than 10 min -> Expired; a fresh orphan is left alone", async () => {
  await BkashPayment.deleteMany({});
  const user = await createUser();
  const makeOrphan = async (ageMs: number) => {
    const booking = await createBooking(user, fixture);
    const invoice = crypto.randomBytes(5).toString("hex");
    const payment = await Payment.create({
      user: user._id,
      booking: booking._id,
      transactionId: invoice,
      amount: 100,
      paymentStatus: "Initiated",
      paymentType: "Advance Payment",
      paymentMethod: "Bkash",
    });
    const record = await BkashPayment.create({
      payment: payment._id,
      booking: booking._id,
      user: user._id,
      paymentType: "Advance Payment",
      invoiceNumber: invoice,
      amount: 100,
    });
    await BkashPayment.collection.updateOne({ _id: record._id }, { $set: { createdAt: new Date(Date.now() - ageMs) } });
    return record;
  };
  const old = await makeOrphan(15 * MINUTE);
  const fresh = await makeOrphan(2 * MINUTE);
  await withGateway({}, async () => {
    assert.equal((await BkashPaymentService.reconcile()).expired, 1);
  });
  assert.equal((await reload(old)).record.status, "Expired");
  assert.equal((await reload(old)).payment.paymentStatus, "Failed");
  assert.equal((await reload(fresh)).record.status, "Initiated");
});

// ---------- P5-T6: booking action retries ----------

const completedButUnapplied = async (): Promise<IBkashPayment> => {
  const record = await agedPayment(MINUTE);
  const original = BookingService.checkinByUser;
  BookingService.checkinByUser = async () => {
    throw new Error("temporary failure");
  };
  try {
    await withGateway({ execute: okExecute("100.00") }, async () => {
      await BkashPaymentService.handleCallback(record.bkashPaymentId ?? "", "success");
    });
  } finally {
    BookingService.checkinByUser = original;
  }
  const state = await reload(record);
  assert.equal(state.record.status, "Completed");
  assert.equal(state.record.bookingApplied, false);
  return record;
};

test("P5-T6: a failed booking action is retried by the cron and applied", async () => {
  const record = await completedButUnapplied();
  await withGateway({}, async () => {
    assert.equal((await BkashPaymentService.reconcile()).applyRetried, 1);
  });
  const state = await reload(record);
  assert.equal(state.record.bookingApplied, true);
  assert.equal(state.booking.bookingStatus, "Checkin");
});

test("P5-T6: after maxApplyAttempts the cron gives up to manual review", async () => {
  const record = await completedButUnapplied();
  await BkashPayment.updateOne({ _id: record._id }, { $set: { applyAttempts: bkashConfig.maxApplyAttempts } });
  await withGateway({}, async () => {
    const summary = await BkashPaymentService.reconcile();
    assert.equal(summary.applyExhausted, 1);
    assert.equal(summary.applyRetried, 0);
  });
  const state = await reload(record);
  assert.equal(state.record.needsManualReview, true);
  assert.equal(state.record.reviewReason, "APPLY_FAILED");
  assert.equal(state.booking.bookingStatus, "Booked");
});

test("P5-T6: records already in manual review are never retried", async () => {
  const record = await completedButUnapplied();
  await BkashPayment.updateOne({ _id: record._id }, { $set: { needsManualReview: true, reviewReason: "BOOKING_STATE_CHANGED" } });
  await withGateway({}, async () => {
    assert.equal((await BkashPaymentService.reconcile()).applyRetried, 0);
  });
  assert.equal((await reload(record)).booking.bookingStatus, "Booked");
});

// ---------- P5-T2: concurrency ----------

test("P5-T2: two instances reconciling at once execute and apply exactly once", async () => {
  const record = await agedPayment(5 * MINUTE, { callbackSuccessAt: new Date() });
  const slowExecute: ExecuteImpl = async (paymentId) => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    return okExecute("100.00")(paymentId);
  };
  await withGateway({ query: queryStatus("Initiated"), execute: slowExecute }, async (calls) => {
    const [first, second] = await Promise.all([BkashPaymentService.reconcile(), BkashPaymentService.reconcile()]);
    assert.equal(first.reconciled.success + second.reconciled.success, 1);
    assert.equal(calls.execute.length, 1);
  });
  const state = await reload(record);
  assert.equal(state.record.logs.filter((entry) => entry.step === "apply").length, 1);
});

// ---------- audit fixes (P5-T10..T13) ----------

test("P5-T10: no token -> execute not marked as sent, record stays open for a later run", async () => {
  // only an approved payment (callbackSuccessAt) would attempt execute; without a token it must not mark the attempt
  const record = await agedPayment(5 * MINUTE, { callbackSuccessAt: new Date() });
  await withGateway({ query: queryStatus("Initiated"), tokenAvailable: false }, async (calls) => {
    assert.equal((await BkashPaymentService.reconcile()).reconciled.pending, 1);
    assert.equal(calls.execute.length, 0);
  });
  let state = await reload(record);
  assert.equal(state.record.executeSentAt, undefined);
  assert.equal(state.record.status, "Initiated");
  await withGateway({ query: queryStatus("Initiated"), execute: okExecute("100.00") }, async () => {
    assert.equal((await BkashPaymentService.reconcile()).reconciled.success, 1);
  });
  state = await reload(record);
  assert.equal(state.record.bookingApplied, true);
});

test("P5-T11: a processor whose lease was taken over never executes", async () => {
  const record = await agedPayment(5 * MINUTE, { status: "Processing", lockedUntil: new Date(Date.now() - MINUTE) });
  const stale = await BkashPayment.findById(record._id);
  assert.ok(stale);
  // another processor claimed it meanwhile
  await BkashPayment.updateOne({ _id: record._id }, { $set: { lockedUntil: new Date(Date.now() + MINUTE) } });
  await withGateway({ query: queryStatus("Initiated") }, async (calls) => {
    assert.equal(await BkashPaymentService.processPayment(stale), "pending");
    assert.equal(calls.execute.length, 0);
  });
  const state = await reload(record);
  assert.equal(state.record.executeSentAt, undefined);
  assert.ok((state.record.lockedUntil?.getTime() ?? 0) > Date.now(), "the new holder's lease is untouched");
});

test("P5-T11: bKash confirms payment for a record already closed -> Completed + PAID_AFTER_CLOSE, Payment Completed", async () => {
  const record = await agedPayment(5 * MINUTE, { status: "Processing", executeSentAt: new Date() });
  const stale = await BkashPayment.findById(record._id);
  assert.ok(stale);
  await BkashPayment.updateOne({ _id: record._id }, { $set: { status: "Expired" } });
  await Payment.updateOne({ _id: record.payment }, { $set: { paymentStatus: "Failed" } });
  await withGateway({ query: queryStatus("Completed") }, async () => {
    assert.equal(await BkashPaymentService.processPayment(stale, "reconcile"), "pending");
  });
  const state = await reload(record);
  assert.equal(state.record.status, "Completed");
  assert.equal(state.record.needsManualReview, true);
  assert.equal(state.record.reviewReason, "PAID_AFTER_CLOSE");
  assert.equal(state.record.bookingApplied, false);
  assert.equal(state.payment.paymentStatus, "Completed");
});

test("P5-T12: success redirect while the cron held the record -> next run executes first", async () => {
  const record = await agedPayment(5 * MINUTE, { status: "Processing", lockedUntil: new Date(Date.now() + MINUTE) });
  await withGateway({}, async () => {
    assert.equal((await BkashPaymentService.handleCallback(record.bkashPaymentId ?? "", "success")).result, "pending");
  });
  assert.ok((await reload(record)).record.callbackSuccessAt);
  // the cron's run ends and gives the record back
  await BkashPayment.updateOne({ _id: record._id }, { $set: { status: "Initiated" }, $unset: { lockedUntil: 1 } });
  await withGateway({ execute: okExecute("100.00") }, async (calls) => {
    assert.equal((await BkashPaymentService.reconcile()).reconciled.success, 1);
    assert.equal(calls.query.length, 0, "no query-first: the redirect already proved approval");
  });
  assert.equal((await reload(record)).record.bookingApplied, true);
});

test("P5-T13: executed but unresolved for 3 days -> UNRESOLVED review, polling stops", async () => {
  const record = await agedPayment(4 * 24 * HOUR, { status: "Processing", executeSentAt: new Date(Date.now() - 4 * 24 * HOUR) });
  await withGateway({}, async (calls) => {
    const summary = await BkashPaymentService.reconcile();
    assert.equal(summary.unresolved, 1);
    assert.equal(calls.query.length, 0);
  });
  const state = await reload(record);
  assert.equal(state.record.reviewReason, "UNRESOLVED");
  assert.equal(state.record.status, "Processing");
  assert.equal(state.payment.paymentStatus, "Initiated");
});

test("audit #4: authorized but execute already sent -> one query per run, not two", async () => {
  await agedPayment(5 * MINUTE, { status: "Processing", executeSentAt: new Date() });
  await withGateway({ query: queryStatus("Authorized") }, async (calls) => {
    assert.equal((await BkashPaymentService.reconcile()).reconciled.pending, 1);
    assert.equal(calls.query.length, 1);
  });
});

test("audit #6: bKash reports Cancelled -> record and Payment Cancelled, not Failed", async () => {
  const record = await agedPayment(5 * MINUTE);
  await withGateway({ query: queryStatus("Cancelled") }, async () => {
    await BkashPaymentService.reconcile();
  });
  const state = await reload(record);
  assert.equal(state.record.status, "Cancelled");
  assert.equal(state.payment.paymentStatus, "Cancelled");
});

test("P5-T7: one record throwing does not stop the others", async () => {
  await BkashPayment.deleteMany({});
  const user = await createUser();
  const broken = await startPayment(user, await createBooking(user, fixture));
  const healthy = await startPayment(user, await createBooking(user, fixture));
  for (const record of [broken, healthy]) {
    await BkashPayment.collection.updateOne({ _id: record._id }, { $set: { createdAt: new Date(Date.now() - 5 * MINUTE) } });
  }
  const query: QueryImpl = async (paymentId) => {
    if (paymentId === broken.bkashPaymentId) throw new Error("boom");
    return queryStatus("Completed")(paymentId);
  };
  await withGateway({ query }, async () => {
    const summary = await BkashPaymentService.reconcile();
    assert.equal(summary.reconciled.success, 1);
    assert.equal(summary.reconciled.pending, 1);
  });
  assert.equal((await reload(healthy)).record.bookingApplied, true);
  assert.equal((await reload(broken)).record.status, "Initiated");
});
