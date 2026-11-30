/**
 * Phase 3 - starting bKash payments: service rules and HTTP endpoints (threats P3-T1..T12).
 * bKash itself is stubbed (create is blocked by 2049 until the callback URL is whitelisted).
 */
import { before, after } from "node:test";
import assert from "node:assert/strict";
import { AddressInfo } from "net";
import { Server } from "http";
import express from "express";
import axios from "axios";
import { Payment } from "../../src/models/Payment";
import { Booking } from "../../src/models/Booking";
import { BkashPayment } from "../../src/models/BkashPayment";
import BkashPaymentService from "../../src/api/v2/services/BkashPaymentService";
import { BkashRoute } from "../../src/api/v2/routes/BkashRoute";
import { generateAccessToken } from "../../src/utils/JwtUtils";
import { connectTestDb, disconnectTestDb, exitWhenDone, test } from "./helpers";
import {
  createBooking,
  createParkingSpace,
  createPromoCode,
  createUser,
  minutePackage,
  okCreate,
  stubCreatePayment,
  SpaceFixture,
} from "./fixtures";

const NOT_FOUND = "No records found.";
const GENERIC = "Operation failed.";

let fixture: SpaceFixture;
let server: Server;
let baseUrl: string;

before(async () => {
  await connectTestDb();
  fixture = await createParkingSpace();
  const app = express();
  app.use(express.json());
  app.use("/api/v2/bkash", BkashRoute);
  server = app.listen(0);
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v2/bkash`;
});

after(async () => {
  server.close();
  await disconnectTestDb();
  exitWhenDone();
});

const withStub = async (impl: Parameters<typeof stubCreatePayment>[0], fn: (calls: ReturnType<typeof stubCreatePayment>["calls"]) => Promise<void>) => {
  const stub = stubCreatePayment(impl);
  try {
    await fn(stub.calls);
  } finally {
    stub.restore();
  }
};

// ---------- advance payment ----------

test("advance: creates Payment + BkashPayment and returns the bKash URL; amount comes from the DB", async () => {
  const user = await createUser();
  const booking = await createBooking(user, fixture);
  await withStub(okCreate, async (calls) => {
    const result = await BkashPaymentService.initAdvancePayment(String(user._id), String(booking._id));
    assert.equal(result.redirect, "paymentGateway");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].amount, 100);
    assert.equal(calls[0].payerReference, user.mobileNumber);

    const payment = await Payment.findOne({ booking: booking._id });
    assert.equal(payment?.paymentStatus, "Initiated");
    assert.equal(payment?.paymentMethod, "Bkash");
    assert.equal(payment?.paymentType, "Advance Payment");
    assert.equal(payment?.amount, 100);
    assert.equal(calls[0].invoiceNumber, payment?.transactionId);

    const record = await BkashPayment.findOne({ payment: payment?._id });
    assert.equal(record?.status, "Initiated");
    assert.equal(record?.invoiceNumber, payment?.transactionId);
    assert.equal(record?.bkashPaymentId, `TR${payment?.transactionId}`);
    assert.equal(result.redirect === "paymentGateway" && result.redirectGatewayURL, record?.bkashURL);
    assert.equal(record?.logs.length, 1);
  });
});

test("P3-T1: another user's booking is not found", async () => {
  const owner = await createUser();
  const attacker = await createUser();
  const booking = await createBooking(owner, fixture);
  await withStub(okCreate, async (calls) => {
    await assert.rejects(BkashPaymentService.initAdvancePayment(String(attacker._id), String(booking._id)), { message: NOT_FOUND });
    assert.equal(calls.length, 0);
  });
});

test("advance: booking not in Booked state is not found", async () => {
  const user = await createUser();
  const booking = await createBooking(user, fixture, { bookingStatus: "Checkin" });
  await assert.rejects(BkashPaymentService.initAdvancePayment(String(user._id), String(booking._id)), { message: NOT_FOUND });
});

test("P3-T6: double tap within the window reuses the same bKash payment", async () => {
  const user = await createUser();
  const booking = await createBooking(user, fixture);
  await withStub(okCreate, async (calls) => {
    const first = await BkashPaymentService.initAdvancePayment(String(user._id), String(booking._id));
    const second = await BkashPaymentService.initAdvancePayment(String(user._id), String(booking._id));
    assert.deepEqual(second, first);
    assert.equal(calls.length, 1);
    assert.equal(await BkashPayment.countDocuments({ booking: booking._id }), 1);
  });
});

test("P3-T6: after the reuse window a new bKash payment is created", async () => {
  const user = await createUser();
  const booking = await createBooking(user, fixture);
  await withStub(okCreate, async (calls) => {
    await BkashPaymentService.initAdvancePayment(String(user._id), String(booking._id));
    await BkashPayment.collection.updateMany({ booking: booking._id }, { $set: { createdAt: new Date(Date.now() - 10 * 60 * 1000) } });
    await BkashPaymentService.initAdvancePayment(String(user._id), String(booking._id));
    assert.equal(calls.length, 2);
  });
});

for (const [label, outcome] of [
  ["failed", { outcome: "failed", code: "2049", message: "Invalid Merchant Callback URL", raw: { externalCode: "2049" } }],
  ["unknown", { outcome: "unknown", error: "ECONNABORTED: timeout" }],
] as const) {
  test(`P3-T7/T8: gateway ${label} -> generic message, Payment and BkashPayment both Failed`, async () => {
    const user = await createUser();
    const booking = await createBooking(user, fixture);
    await withStub(async () => outcome, async () => {
      await assert.rejects(BkashPaymentService.initAdvancePayment(String(user._id), String(booking._id)), { message: GENERIC });
    });
    const payment = await Payment.findOne({ booking: booking._id });
    const record = await BkashPayment.findOne({ booking: booking._id });
    assert.equal(payment?.paymentStatus, "Failed");
    assert.equal(record?.status, "Failed");
    assert.ok(record?.logs[0]?.error, "failure is logged on the record");
  });
}

test("P3-T8: configuration errors never leak to the user", async () => {
  const user = await createUser();
  const booking = await createBooking(user, fixture);
  await withStub(async () => {
    throw new Error("bKash is not configured: BKASH_APP_KEY missing");
  }, async () => {
    await assert.rejects(BkashPaymentService.initAdvancePayment(String(user._id), String(booking._id)), { message: GENERIC });
  });
  assert.equal((await Payment.findOne({ booking: booking._id }))?.paymentStatus, "Failed");
  assert.equal((await BkashPayment.findOne({ booking: booking._id }))?.status, "Failed");
});

test("P3-T9: fractional promo discount is rounded to 2 decimals and amount + discount = price", async () => {
  const user = await createUser();
  const booking = await createBooking(user, fixture, { package: { ...minutePackage, price: 99 } });
  await createPromoCode("ROUND125", 12.5);
  await withStub(okCreate, async (calls) => {
    await BkashPaymentService.initAdvancePayment(String(user._id), String(booking._id), "ROUND125");
    const payment = await Payment.findOne({ booking: booking._id });
    assert.equal(calls[0].amount, 86.62);
    assert.equal(payment?.discountAmount, 12.38);
    assert.equal(Math.round(((payment?.amount ?? 0) + (payment?.discountAmount ?? 0)) * 100), 9900);
  });
});

test("audit: a negative promo discount in the DB never raises the price", async () => {
  const user = await createUser();
  const booking = await createBooking(user, fixture);
  await createPromoCode("BADNEG", -20);
  await withStub(okCreate, async (calls) => {
    await BkashPaymentService.initAdvancePayment(String(user._id), String(booking._id), "BADNEG");
    assert.equal(calls[0].amount, 100);
  });
});

test("advance: invalid promo code returns the promo error", async () => {
  const user = await createUser();
  const booking = await createBooking(user, fixture);
  await assert.rejects(BkashPaymentService.initAdvancePayment(String(user._id), String(booking._id), "NOPE"), { message: "Invalid Promocode" });
});

test("advance: 100% promo checks in without contacting bKash", async () => {
  const user = await createUser();
  const booking = await createBooking(user, fixture);
  await createPromoCode("FREE100", 100);
  await withStub(okCreate, async (calls) => {
    const result = await BkashPaymentService.initAdvancePayment(String(user._id), String(booking._id), "FREE100");
    assert.equal(result.redirect, "bookingDetails");
    assert.equal(calls.length, 0);
  });
  assert.equal((await Booking.findById(booking._id))?.bookingStatus, "Checkin");
  const payment = await Payment.findOne({ booking: booking._id });
  assert.equal(payment?.paymentStatus, "Completed");
  assert.equal(payment?.amount, 0);
  assert.equal(await BkashPayment.countDocuments({ booking: booking._id }), 0);
});

// ---------- extension ----------

test("extension: sets requestedExtendPackage and charges the package price", async () => {
  const user = await createUser();
  const booking = await createBooking(user, fixture, { bookingStatus: "Checkin" });
  await withStub(okCreate, async (calls) => {
    await BkashPaymentService.initExtendPayment(String(user._id), String(booking._id), fixture.carMinutePackageId);
    assert.equal(calls[0].amount, 100);
  });
  const updated = await Booking.findById(booking._id);
  assert.equal(updated?.requestedExtendPackage?.amount, 100);
  const requestedPackage = updated?.requestedExtendPackage?.package as { _id?: unknown } | undefined;
  assert.equal(String(requestedPackage?._id), fixture.carMinutePackageId);
  assert.equal((await BkashPayment.findOne({ booking: booking._id }))?.paymentType, "Extension Payment");
});

test("extension: package / booking rule violations return the existing messages", async () => {
  const user = await createUser();
  const checkedIn = await createBooking(user, fixture, { bookingStatus: "Checkin" });
  await assert.rejects(
    BkashPaymentService.initExtendPayment(String(user._id), String(checkedIn._id), fixture.bikeMinutePackageId),
    { message: "The duration of the package you selected is not a match for the vehicle/shop" }
  );
  await assert.rejects(
    BkashPaymentService.initExtendPayment(String(user._id), String(checkedIn._id), fixture.carDayPackageId),
    { message: "Invalid Package" }
  );
  await assert.rejects(
    BkashPaymentService.initExtendPayment(String(user._id), String(checkedIn._id), "0123456789abcdef01234567"),
    { message: "Invalid Package" }
  );
  const dayBooking = await createBooking(user, fixture, {
    bookingStatus: "Checkin",
    package: { name: "1 day", parkingCategory: "Car", durationType: "Day", duration: 1, price: 500 },
  });
  await assert.rejects(
    BkashPaymentService.initExtendPayment(String(user._id), String(dayBooking._id), fixture.carMinutePackageId),
    { message: "Parking extensions are not available. Please make a new booking and park again" }
  );
});

// ---------- due ----------

test("due: charges exactly the due amount", async () => {
  const user = await createUser();
  const booking = await createBooking(user, fixture, { bookingStatus: "Completed", hasDue: true, dueAmount: 75.5 });
  await withStub(okCreate, async (calls) => {
    await BkashPaymentService.initDuePayment(String(user._id), String(booking._id));
    assert.equal(calls[0].amount, 75.5);
  });
});

test("due: booking without due is not found", async () => {
  const user = await createUser();
  const booking = await createBooking(user, fixture, { bookingStatus: "Completed", hasDue: false, dueAmount: 0 });
  await assert.rejects(BkashPaymentService.initDuePayment(String(user._id), String(booking._id)), { message: NOT_FOUND });
});

// ---------- HTTP endpoints ----------

const call = (path: string, body: unknown, token?: string) =>
  axios.put(`${baseUrl}${path}`, body, {
    validateStatus: () => true,
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });

test("HTTP: missing token is rejected", async () => {
  const response = await call("/bookings/0123456789abcdef01234567/advance-payment", {});
  assert.equal(response.data.success, false);
  assert.equal(response.data.status, 401);
});

test("P3-T2 HTTP: agent token is rejected", async () => {
  const agent = await createUser({ userType: "Agent" });
  const token = generateAccessToken({ userId: String(agent._id), userType: "Agent" });
  const response = await call("/bookings/0123456789abcdef01234567/advance-payment", {}, token);
  assert.equal(response.data.success, false);
  assert.equal(response.data.message, "Unauthorized request");
});

test("P3-T4 HTTP: malformed booking id is a validation error", async () => {
  const user = await createUser();
  const token = generateAccessToken({ userId: String(user._id), userType: "User" });
  const response = await call("/bookings/not-an-id/advance-payment", {}, token);
  assert.equal(response.data.success, false);
  assert.equal(response.data.message, "Validation error. Please check your input");
});

test("P3-T5 HTTP: operator injection in promocode / package is rejected before any query", async () => {
  const user = await createUser();
  const booking = await createBooking(user, fixture);
  const token = generateAccessToken({ userId: String(user._id), userType: "User" });
  await withStub(okCreate, async (calls) => {
    const advance = await call(`/bookings/${booking._id}/advance-payment`, { promocode: { $gt: "" } }, token);
    const extend = await call(`/bookings/${booking._id}/extend-payment`, { package: { $ne: null } }, token);
    assert.equal(advance.data.message, "Validation error. Please check your input");
    assert.equal(extend.data.message, "Validation error. Please check your input");
    assert.equal(calls.length, 0);
  });
  assert.equal(await Payment.countDocuments({ booking: booking._id }), 0);
});

test("audit HTTP: ?jwtUserId / ?jwtUserType in the URL cannot impersonate another user or role", async () => {
  const victim = await createUser();
  const attacker = await createUser();
  const victimBooking = await createBooking(victim, fixture);
  const attackerToken = generateAccessToken({ userId: String(attacker._id), userType: "User" });
  await withStub(okCreate, async (calls) => {
    const response = await call(
      `/bookings/${victimBooking._id}/advance-payment?jwtUserId=${victim._id}&jwtUserType=User`,
      {},
      attackerToken
    );
    assert.equal(response.data.success, false);
    assert.equal(response.data.message, NOT_FOUND);
    assert.equal(calls.length, 0);
  });
  assert.equal(await Payment.countDocuments({ booking: victimBooking._id }), 0);
});

test("P3-T3 HTTP: amount sent by the client is ignored", async () => {
  const user = await createUser();
  const booking = await createBooking(user, fixture);
  const token = generateAccessToken({ userId: String(user._id), userType: "User" });
  await withStub(okCreate, async (calls) => {
    const response = await call(`/bookings/${booking._id}/advance-payment`, { amount: 1, price: 1 }, token);
    assert.equal(response.data.success, true);
    assert.equal(response.data.data.redirect, "paymentGateway");
    assert.equal(calls[0].amount, 100);
  });
});

test("P3-T8 HTTP: gateway failure returns only the generic message", async () => {
  const user = await createUser();
  const booking = await createBooking(user, fixture);
  const token = generateAccessToken({ userId: String(user._id), userType: "User" });
  await withStub(async () => {
    throw new Error("bKash is not configured: BKASH_APP_SECRET missing");
  }, async () => {
    const advance = await call(`/bookings/${booking._id}/advance-payment`, {}, token);
    assert.equal(advance.data.success, false);
    assert.equal(advance.data.message, GENERIC);
    assert.ok(!JSON.stringify(advance.data).includes("BKASH"), "no configuration detail in the response");
  });
});
