/**
 * Phase 4 - callback, finalize, booking action, result pages (threats P4-T1..T13).
 * bKash itself is stubbed (create is blocked by 2049 until the callback URL is whitelisted).
 */
import { before, after } from "node:test";
import assert from "node:assert/strict";
import path from "path";
import { Types } from "mongoose";
import { AddressInfo } from "net";
import { Server } from "http";
import express from "express";
import axios from "axios";
import { Payment } from "../../src/models/Payment";
import { Booking, IBooking } from "../../src/models/Booking";
import { IUser } from "../../src/models/User";
import { BkashPayment, IBkashPayment } from "../../src/models/BkashPayment";
import BkashPaymentService from "../../src/api/v2/services/BkashPaymentService";
import BookingService from "../../src/api/v2/services/BookingService";
import { BkashWebRoute } from "../../src/web/routes/BkashWebRoute";
import { connectTestDb, disconnectTestDb, exitWhenDone, test } from "./helpers";
import {
  createBooking,
  createParkingSpace,
  createUser,
  ExecuteImpl,
  failedOutcome,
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

let fixture: SpaceFixture;
let server: Server;
let baseUrl: string;

before(async () => {
  await connectTestDb();
  fixture = await createParkingSpace();
  const app = express();
  app.set("view engine", "ejs");
  app.set("views", path.join(__dirname, "../../src/web/views"));
  app.use("/web/bkash", BkashWebRoute);
  server = app.listen(0);
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/web/bkash`;
});

after(async () => {
  server.close();
  await disconnectTestDb();
  exitWhenDone();
});

// ---------- helpers ----------

type Start = (user: IUser, booking: IBooking) => Promise<unknown>;
const startAdvance: Start = (user, booking) => BkashPaymentService.initAdvancePayment(String(user._id), String(booking._id));
const startDue: Start = (user, booking) => BkashPaymentService.initDuePayment(String(user._id), String(booking._id));
const startExtend: Start = (user, booking) =>
  BkashPaymentService.initExtendPayment(String(user._id), String(booking._id), fixture.carMinutePackageId);

/** Starts a payment through the real Phase 3 flow (create stubbed) and returns its record. */
const startPayment = async (user: IUser, booking: IBooking, start: Start = startAdvance): Promise<IBkashPayment> => {
  const stub = stubCreatePayment(okCreate);
  try {
    await start(user, booking);
  } finally {
    stub.restore();
  }
  const record = await BkashPayment.findOne({ booking: booking._id }).sort({ createdAt: -1 });
  assert.ok(record?.bkashPaymentId, "payment started");
  return record;
};

const withGateway = async (
  impl: { execute?: ExecuteImpl; query?: QueryImpl },
  fn: (calls: { execute: string[]; query: string[] }) => Promise<void>
) => {
  const notExpected = (name: string) => async (): Promise<never> => {
    throw new Error(`${name} must not be called`);
  };
  const execute = stubExecutePayment(impl.execute ?? notExpected("execute"));
  const query = stubQueryPayment(impl.query ?? notExpected("query"));
  const token = stubCheckToken();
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

const paymentIdOf = (record: IBkashPayment): string => record.bkashPaymentId ?? "";

// ---------- success paths ----------

test("advance: success callback executes, completes Payment + record and checks the booking in", async () => {
  const user = await createUser();
  const record = await startPayment(user, await createBooking(user, fixture));
  await withGateway({ execute: okExecute("100.00") }, async (calls) => {
    const outcome = await BkashPaymentService.handleCallback(paymentIdOf(record), "success");
    assert.deepEqual(outcome, { result: "success", transactionId: record.invoiceNumber });
    assert.equal(calls.execute.length, 1);
    assert.equal(calls.query.length, 0);
  });
  const state = await reload(record);
  assert.equal(state.record.status, "Completed");
  assert.equal(state.record.trxId, `TRX${record.invoiceNumber}`);
  assert.equal(state.record.bookingApplied, true);
  assert.equal(state.record.lockedUntil, undefined);
  assert.equal(state.payment.paymentStatus, "Completed");
  assert.ok(state.payment.paymentLog, "bKash response stored on Payment");
  assert.equal(state.booking.bookingStatus, "Checkin");
  assert.equal(state.booking.parkingCharges?.advanceParkingCharge?.amount, 100);
});

test("extension: success applies the requested package exactly like SSLCommerz", async () => {
  const user = await createUser();
  const booking = await createBooking(user, fixture, {
    bookingStatus: "Checkin",
    checkinAt: new Date(),
    expectedCheckoutTime: new Date(Date.now() + 60 * 60 * 1000),
    parkingCharges: { advanceParkingCharge: { amount: 100 }, extendedParkingCharge: [] },
  });
  const record = await startPayment(user, booking, startExtend);
  await withGateway({ execute: okExecute("100.00") }, async () => {
    assert.equal((await BkashPaymentService.handleCallback(paymentIdOf(record), "success")).result, "success");
  });
  const state = await reload(record);
  assert.equal(state.record.bookingApplied, true);
  assert.equal(state.booking.requestedExtendPackage, undefined);
  assert.equal(state.booking.parkingCharges?.extendedParkingCharge?.length, 1);
  assert.ok((state.booking.expectedCheckoutTime?.getTime() ?? 0) > (booking.expectedCheckoutTime?.getTime() ?? 0), "checkout time extended");
});

test("due: success clears the due", async () => {
  const user = await createUser();
  const booking = await createBooking(user, fixture, { bookingStatus: "Completed", hasDue: true, dueAmount: 75.5 });
  const record = await startPayment(user, booking, startDue);
  await withGateway({ execute: okExecute("75.50") }, async () => {
    assert.equal((await BkashPaymentService.handleCallback(paymentIdOf(record), "success")).result, "success");
  });
  const state = await reload(record);
  assert.equal(state.record.bookingApplied, true);
  assert.equal(state.booking.hasDue, false);
  assert.equal(state.booking.dueAmount, 0);
});

// ---------- P4-T1 / T3 / T4: bKash decides, not the redirect ----------

test("P4-T1: forged success on an unpaid payment -> Failed, booking untouched", async () => {
  const user = await createUser();
  const record = await startPayment(user, await createBooking(user, fixture));
  await withGateway({ execute: async () => failedOutcome("2056"), query: queryStatus("Initiated") }, async (calls) => {
    assert.equal((await BkashPaymentService.handleCallback(paymentIdOf(record), "success")).result, "failed");
    assert.equal(calls.query.length, 1, "failure confirmed by query");
  });
  const state = await reload(record);
  assert.equal(state.record.status, "Failed");
  assert.equal(state.payment.paymentStatus, "Failed");
  assert.equal(state.booking.bookingStatus, "Booked");
});

test("P4-T4: execute rejected as 'already completed' but query says Completed -> success", async () => {
  const user = await createUser();
  const record = await startPayment(user, await createBooking(user, fixture));
  await withGateway({ execute: async () => failedOutcome("2062"), query: queryStatus("Completed") }, async () => {
    assert.equal((await BkashPaymentService.handleCallback(paymentIdOf(record), "success")).result, "success");
  });
  const state = await reload(record);
  assert.equal(state.record.status, "Completed");
  assert.equal(state.booking.bookingStatus, "Checkin");
});

test("P4-T3: execute timeout, query Completed -> success without a second execute", async () => {
  const user = await createUser();
  const record = await startPayment(user, await createBooking(user, fixture));
  await withGateway({ execute: async () => unknownOutcome, query: queryStatus("Completed") }, async (calls) => {
    assert.equal((await BkashPaymentService.handleCallback(paymentIdOf(record), "success")).result, "success");
    assert.equal(calls.execute.length, 1);
  });
  assert.equal((await reload(record)).record.status, "Completed");
});

test("P4-T3: execute and query both unclear -> pending, record kept Processing with the lease released", async () => {
  const user = await createUser();
  const record = await startPayment(user, await createBooking(user, fixture));
  await withGateway({ execute: async () => unknownOutcome, query: async () => unknownOutcome }, async () => {
    assert.equal((await BkashPaymentService.handleCallback(paymentIdOf(record), "success")).result, "pending");
  });
  const state = await reload(record);
  assert.equal(state.record.status, "Processing");
  assert.ok((state.record.lockedUntil?.getTime() ?? Infinity) <= Date.now(), "lease released for the cron");
  assert.equal(state.payment.paymentStatus, "Initiated");
  assert.equal(state.booking.bookingStatus, "Booked");
});

test("P4-T3: execute failed but query unclear -> pending, never Failed", async () => {
  const user = await createUser();
  const record = await startPayment(user, await createBooking(user, fixture));
  await withGateway({ execute: async () => failedOutcome("2062"), query: async () => unknownOutcome }, async () => {
    assert.equal((await BkashPaymentService.handleCallback(paymentIdOf(record), "success")).result, "pending");
  });
  assert.equal((await reload(record)).record.status, "Processing");
});

test("audit D1: execute says 'already executed' and query still Initiated -> pending, never Failed", async () => {
  const user = await createUser();
  const record = await startPayment(user, await createBooking(user, fixture));
  await withGateway({ execute: async () => failedOutcome("2062"), query: queryStatus("Initiated") }, async () => {
    assert.equal((await BkashPaymentService.handleCallback(paymentIdOf(record), "success")).result, "pending");
  });
  assert.equal((await reload(record)).record.status, "Processing");
});

test("audit D1/P4-T14: a released payment is never executed again, later runs only query", async () => {
  const user = await createUser();
  const record = await startPayment(user, await createBooking(user, fixture));
  await withGateway({ execute: async () => unknownOutcome, query: async () => unknownOutcome }, async () => {
    assert.equal((await BkashPaymentService.handleCallback(paymentIdOf(record), "success")).result, "pending");
  });
  await withGateway({ query: queryStatus("Initiated") }, async (calls) => {
    assert.equal((await BkashPaymentService.handleCallback(paymentIdOf(record), "success")).result, "pending");
    assert.equal(calls.query.length, 1);
  });
  assert.equal((await reload(record)).record.status, "Processing", "unanswered execute keeps it open for the cron");
  await withGateway({ query: queryStatus("Completed") }, async () => {
    assert.equal((await BkashPaymentService.handleCallback(paymentIdOf(record), "success")).result, "success");
  });
  assert.equal((await reload(record)).booking.bookingStatus, "Checkin");
});

test("audit D1: lease expires mid-execute, second processor does not execute and cannot fail the payment", async () => {
  const user = await createUser();
  const record = await startPayment(user, await createBooking(user, fixture));
  let releaseExecute: () => void = () => undefined;
  const executeGate = new Promise<void>((resolve) => (releaseExecute = resolve));
  const slowExecute: ExecuteImpl = async (paymentId) => {
    await executeGate;
    return okExecute("100.00")(paymentId);
  };
  await withGateway({ execute: slowExecute, query: queryStatus("Initiated") }, async (calls) => {
    const first = BkashPaymentService.handleCallback(paymentIdOf(record), "success");
    await new Promise((resolve) => setTimeout(resolve, 100));
    // the first processor's lease runs out while bKash is still executing
    await BkashPayment.updateOne({ _id: record._id }, { $set: { lockedUntil: new Date(Date.now() - 1000) } });
    assert.equal((await BkashPaymentService.handleCallback(paymentIdOf(record), "success")).result, "pending");
    assert.equal((await reload(record)).record.status, "Processing");
    releaseExecute();
    assert.equal((await first).result, "success");
    assert.equal(calls.execute.length, 1);
  });
  const state = await reload(record);
  assert.equal(state.record.status, "Completed");
  assert.equal(state.payment.paymentStatus, "Completed");
});

test("audit D3: Payment changed by the existing SSLCommerz failed route is corrected to Completed", async () => {
  const user = await createUser();
  const record = await startPayment(user, await createBooking(user, fixture));
  // what /web/pymnt/failed/:transactionId does to any Initiated Payment
  await Payment.updateOne({ _id: record.payment }, { $set: { paymentStatus: "Failed" } });
  await withGateway({ execute: okExecute("100.00") }, async () => {
    assert.equal((await BkashPaymentService.handleCallback(paymentIdOf(record), "success")).result, "success");
  });
  assert.equal((await reload(record)).payment.paymentStatus, "Completed");
});

test("P4-T10: gateway throwing (e.g. not configured) -> pending, nothing lost", async () => {
  const user = await createUser();
  const record = await startPayment(user, await createBooking(user, fixture));
  await withGateway({ execute: async () => Promise.reject(new Error("bKash is not configured")) }, async () => {
    assert.equal((await BkashPaymentService.handleCallback(paymentIdOf(record), "success")).result, "pending");
  });
  assert.equal((await reload(record)).record.status, "Processing");
});

// ---------- P4-T2 / T12: exactly once ----------

test("P4-T2: second callback does not execute again and does not re-apply", async () => {
  const user = await createUser();
  const record = await startPayment(user, await createBooking(user, fixture));
  await withGateway({ execute: okExecute("100.00") }, async (calls) => {
    await BkashPaymentService.handleCallback(paymentIdOf(record), "success");
    const checkinAt = (await reload(record)).booking.checkinAt?.getTime();
    const again = await BkashPaymentService.handleCallback(paymentIdOf(record), "success");
    assert.deepEqual(again, { result: "success", transactionId: record.invoiceNumber });
    assert.equal(calls.execute.length, 1);
    assert.equal((await reload(record)).booking.checkinAt?.getTime(), checkinAt);
  });
});

test("P4-T2: two simultaneous callbacks -> one execute; the other sees pending", async () => {
  const user = await createUser();
  const record = await startPayment(user, await createBooking(user, fixture));
  const slowExecute: ExecuteImpl = async (paymentId) => {
    await new Promise((resolve) => setTimeout(resolve, 150));
    return okExecute("100.00")(paymentId);
  };
  await withGateway({ execute: slowExecute }, async (calls) => {
    const results = await Promise.all([
      BkashPaymentService.handleCallback(paymentIdOf(record), "success"),
      BkashPaymentService.handleCallback(paymentIdOf(record), "success"),
    ]);
    assert.equal(calls.execute.length, 1);
    assert.deepEqual(results.map((item) => item.result).sort(), ["pending", "success"]);
  });
  assert.equal((await reload(record)).record.bookingApplied, true);
});

test("P4-T12: a processor whose lease expired cannot finalize twice", async () => {
  const user = await createUser();
  const record = await startPayment(user, await createBooking(user, fixture));
  await withGateway({ execute: okExecute("100.00") }, async () => {
    await BkashPaymentService.handleCallback(paymentIdOf(record), "success");
  });
  // a stale processor still holding the old Processing snapshot: no second execute, finalize is a no-op
  await withGateway({ query: queryStatus("Completed") }, async () => {
    assert.equal(await BkashPaymentService.processPayment(record), "success");
  });
  const state = await reload(record);
  assert.equal(state.record.logs.filter((entry) => entry.step === "finalize").length, 1);
  assert.equal(state.record.logs.filter((entry) => entry.step === "apply").length, 1);
});

// ---------- P4-T5 / T6 / T7: money taken, booking not applicable ----------

test("P4-T5: amount mismatch -> Completed, flagged AMOUNT_MISMATCH, booking untouched, pending page", async () => {
  const user = await createUser();
  const record = await startPayment(user, await createBooking(user, fixture));
  await withGateway({ execute: okExecute("1.00") }, async () => {
    assert.equal((await BkashPaymentService.handleCallback(paymentIdOf(record), "success")).result, "pending");
  });
  const state = await reload(record);
  assert.equal(state.record.status, "Completed");
  assert.equal(state.record.needsManualReview, true);
  assert.equal(state.record.reviewReason, "AMOUNT_MISMATCH");
  assert.equal(state.record.bookingApplied, false);
  assert.equal(state.payment.paymentStatus, "Completed");
  assert.equal(state.booking.bookingStatus, "Booked");
});

test("P4-T5: invoice mismatch is flagged too", async () => {
  const user = await createUser();
  const record = await startPayment(user, await createBooking(user, fixture));
  const otherInvoice: ExecuteImpl = async (paymentId) => {
    const result = await okExecute("100.00")(paymentId);
    return result.outcome === "ok" ? { ...result, data: { ...result.data, merchantInvoiceNumber: "someoneelse" } } : result;
  };
  await withGateway({ execute: otherInvoice }, async () => {
    await BkashPaymentService.handleCallback(paymentIdOf(record), "success");
  });
  assert.equal((await reload(record)).record.reviewReason, "AMOUNT_MISMATCH");
});

test("P4-T6: booking cancelled while paying -> Completed, BOOKING_STATE_CHANGED", async () => {
  const user = await createUser();
  const booking = await createBooking(user, fixture);
  const record = await startPayment(user, booking);
  await Booking.updateOne({ _id: booking._id }, { $set: { bookingStatus: "Cancelled" } });
  await withGateway({ execute: okExecute("100.00") }, async () => {
    // paid but not applied: pending page, never the success page (audit concern 1)
    assert.equal((await BkashPaymentService.handleCallback(paymentIdOf(record), "success")).result, "pending");
    assert.equal((await BkashPaymentService.handleCallback(paymentIdOf(record), "success")).result, "pending");
  });
  const state = await reload(record);
  assert.equal(state.record.status, "Completed");
  assert.equal(state.record.reviewReason, "BOOKING_STATE_CHANGED");
  assert.equal(state.record.bookingApplied, false);
  assert.equal(state.booking.bookingStatus, "Cancelled");
});

test("P4-T6: two paid payments for one advance -> second flagged DUPLICATE", async () => {
  const user = await createUser();
  const booking = await createBooking(user, fixture);
  const first = await startPayment(user, booking);
  await BkashPayment.collection.updateOne({ _id: first._id }, { $set: { createdAt: new Date(Date.now() - 10 * 60 * 1000) } });
  const second = await startPayment(user, booking);
  assert.notEqual(String(first._id), String(second._id));
  await withGateway({ execute: okExecute("100.00") }, async () => {
    await BkashPaymentService.handleCallback(paymentIdOf(first), "success");
    await BkashPaymentService.handleCallback(paymentIdOf(second), "success");
  });
  assert.equal((await reload(first)).record.bookingApplied, true);
  const state = await reload(second);
  assert.equal(state.record.needsManualReview, true);
  assert.equal(state.record.reviewReason, "DUPLICATE");
});

test("P4-T6: extension replaced by a different-priced package meanwhile -> BOOKING_STATE_CHANGED", async () => {
  const user = await createUser();
  const booking = await createBooking(user, fixture, {
    bookingStatus: "Checkin",
    parkingCharges: { advanceParkingCharge: { amount: 100 }, extendedParkingCharge: [] },
  });
  const record = await startPayment(user, booking, startExtend);
  await Booking.updateOne({ _id: booking._id }, { $set: { "requestedExtendPackage.amount": 500 } });
  await withGateway({ execute: okExecute("100.00") }, async () => {
    await BkashPaymentService.handleCallback(paymentIdOf(record), "success");
  });
  const state = await reload(record);
  assert.equal(state.record.reviewReason, "BOOKING_STATE_CHANGED");
  assert.equal(state.booking.parkingCharges?.extendedParkingCharge?.length, 0);
});

test("audit concern 3: extension replaced by another package at the same price -> not applied", async () => {
  const user = await createUser();
  const booking = await createBooking(user, fixture, {
    bookingStatus: "Checkin",
    parkingCharges: { advanceParkingCharge: { amount: 100 }, extendedParkingCharge: [] },
  });
  const record = await startPayment(user, booking, startExtend);
  assert.equal(String(record.extendPackage), fixture.carMinutePackageId);
  await Booking.updateOne({ _id: booking._id }, { $set: { "requestedExtendPackage.package._id": new Types.ObjectId() } });
  await withGateway({ execute: okExecute("100.00") }, async () => {
    await BkashPaymentService.handleCallback(paymentIdOf(record), "success");
  });
  const state = await reload(record);
  assert.equal(state.record.reviewReason, "BOOKING_STATE_CHANGED");
  assert.equal(state.booking.parkingCharges?.extendedParkingCharge?.length, 0);
});

test("P4-T7: booking method throws -> attempt recorded, retry applies once", async () => {
  const user = await createUser();
  const record = await startPayment(user, await createBooking(user, fixture));
  const original = BookingService.checkinByUser;
  BookingService.checkinByUser = async () => {
    throw new Error("temporary failure");
  };
  try {
    await withGateway({ execute: okExecute("100.00") }, async () => {
      assert.equal((await BkashPaymentService.handleCallback(paymentIdOf(record), "success")).result, "pending");
    });
  } finally {
    BookingService.checkinByUser = original;
  }
  let state = await reload(record);
  assert.equal(state.record.bookingApplied, false);
  assert.equal(state.record.applyAttempts, 1);
  assert.equal(state.record.applyError, "temporary failure");
  assert.equal(state.record.lockedUntil, undefined);

  await BkashPaymentService.applyBookingAction(record._id);
  state = await reload(record);
  assert.equal(state.record.bookingApplied, true);
  assert.equal(state.record.applyError, undefined);
  assert.equal(state.booking.bookingStatus, "Checkin");
  await BkashPaymentService.applyBookingAction(record._id);
  assert.equal((await reload(record)).record.logs.filter((entry) => entry.step === "apply").length, 2);
});

test("P4-T7: method saved the booking and then threw -> retry flags APPLY_FAILED, never re-applies", async () => {
  const user = await createUser();
  const record = await startPayment(user, await createBooking(user, fixture));
  const original = BookingService.checkinByUser;
  BookingService.checkinByUser = async (...args: Parameters<typeof original>) => {
    await original.apply(BookingService, args);
    throw new Error("push failed after save");
  };
  try {
    await withGateway({ execute: okExecute("100.00") }, async () => {
      await BkashPaymentService.handleCallback(paymentIdOf(record), "success");
    });
  } finally {
    BookingService.checkinByUser = original;
  }
  await BkashPaymentService.applyBookingAction(record._id);
  const state = await reload(record);
  assert.equal(state.record.bookingApplied, false);
  assert.equal(state.record.needsManualReview, true);
  assert.equal(state.record.reviewReason, "APPLY_FAILED");
});

// ---------- P4-T9: cancel / failure redirects ----------

test("cancel callback -> Cancelled (+ Payment), later success redirect cannot revive it", async () => {
  const user = await createUser();
  const record = await startPayment(user, await createBooking(user, fixture));
  await withGateway({}, async () => {
    assert.deepEqual(await BkashPaymentService.handleCallback(paymentIdOf(record), "cancel"), {
      result: "cancel",
      transactionId: record.invoiceNumber,
    });
    assert.equal((await BkashPaymentService.handleCallback(paymentIdOf(record), "success")).result, "cancel");
  });
  const state = await reload(record);
  assert.equal(state.record.status, "Cancelled");
  assert.equal(state.payment.paymentStatus, "Cancelled");
});

test("failure callback -> Failed (+ Payment)", async () => {
  const user = await createUser();
  const record = await startPayment(user, await createBooking(user, fixture));
  await withGateway({}, async () => {
    assert.equal((await BkashPaymentService.handleCallback(paymentIdOf(record), "failure")).result, "failed");
  });
  const state = await reload(record);
  assert.equal(state.record.status, "Failed");
  assert.equal(state.payment.paymentStatus, "Failed");
});

test("P4-T9: forged cancel after completion changes nothing", async () => {
  const user = await createUser();
  const record = await startPayment(user, await createBooking(user, fixture));
  await withGateway({ execute: okExecute("100.00") }, async () => {
    await BkashPaymentService.handleCallback(paymentIdOf(record), "success");
  });
  assert.equal((await BkashPaymentService.handleCallback(paymentIdOf(record), "cancel")).result, "success");
  const state = await reload(record);
  assert.equal(state.record.status, "Completed");
  assert.equal(state.payment.paymentStatus, "Completed");
});

test("unknown paymentID -> failed, no transaction id", async () => {
  assert.deepEqual(await BkashPaymentService.handleCallback("TRdoesnotexist", "success"), { result: "failed" });
  assert.deepEqual(await BkashPaymentService.handleCallback("TRdoesnotexist", "cancel"), { result: "failed" });
});

// ---------- HTTP ----------

const get = (pathAndQuery: string) => axios.get(`${baseUrl}${pathAndQuery}`, { maxRedirects: 0, validateStatus: () => true });

test("HTTP: success callback redirects to the success page with our invoice number", async () => {
  const user = await createUser();
  const record = await startPayment(user, await createBooking(user, fixture));
  await withGateway({ execute: okExecute("100.00") }, async () => {
    const response = await get(`/callback?paymentID=${paymentIdOf(record)}&status=success&signature=x`);
    assert.equal(response.status, 302);
    assert.equal(response.headers.location, `/web/bkash/success/${record.invoiceNumber}`);
    assert.equal(response.headers["cache-control"], "no-store");
  });
});

test("P4-T8 HTTP: malformed / injected parameters -> failed page, no data change", async () => {
  const user = await createUser();
  const record = await startPayment(user, await createBooking(user, fixture));
  const id = paymentIdOf(record);
  await withGateway({}, async () => {
    for (const query of [
      "",
      `?paymentID=${id}`,
      `?paymentID=${id}&status=succeeded`,
      `?paymentID[]=${id}&status=success`,
      `?paymentID[$ne]=x&status=cancel`,
      `?paymentID=${"A".repeat(101)}&status=success`,
      `?paymentID=${id}&status=success&status=cancel`,
    ]) {
      const response = await get(`/callback${query}`);
      assert.equal(response.status, 302, query);
      assert.equal(response.headers.location, "/web/bkash/failed/unknown", query);
    }
  });
  assert.equal((await reload(record)).record.status, "Initiated");
});

test("P4-T11 HTTP: redirect target never echoes the query string", async () => {
  const response = await get(`/callback?paymentID=${encodeURIComponent("//evil.example")}&status=cancel`);
  assert.equal(response.headers.location, "/web/bkash/failed/unknown");
});

test("HTTP: result pages render and are not cached", async () => {
  for (const [page, text] of [
    ["success", "Successful"],
    ["failed", ""],
    ["cancel", ""],
    ["pending", "We are confirming your payment"],
  ]) {
    const response = await get(`/${page}/abc123`);
    assert.equal(response.status, 200, page);
    assert.equal(response.headers["cache-control"], "no-store", page);
    assert.ok(String(response.data).includes(text), page);
  }
});
