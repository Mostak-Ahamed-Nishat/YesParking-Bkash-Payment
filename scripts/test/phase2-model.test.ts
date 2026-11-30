/**
 * Phase 2 - BkashPayment model: validation, defaults and index guarantees (threats P2-T1..T5).
 */
import { before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import { Types } from "mongoose";
import { BkashPayment } from "../../src/models/BkashPayment";
import { connectTestDb, disconnectTestDb, exitWhenDone, isDuplicateKeyError, test } from "./helpers";

const validRecord = (overrides: Record<string, unknown> = {}) => ({
  payment: new Types.ObjectId(),
  booking: new Types.ObjectId(),
  user: new Types.ObjectId(),
  paymentType: "Advance Payment",
  invoiceNumber: crypto.randomBytes(5).toString("hex"),
  amount: 100,
  ...overrides,
});

before(async () => {
  await connectTestDb();
  await BkashPayment.syncIndexes();
});

after(async () => {
  await disconnectTestDb();
  exitWhenDone();
});

test("valid record gets safe defaults", async () => {
  const doc = await BkashPayment.create(validRecord());
  assert.equal(doc.status, "Initiated");
  assert.equal(doc.bookingApplied, false);
  assert.equal(doc.applyAttempts, 0);
  assert.equal(doc.needsManualReview, false);
  assert.deepEqual(doc.logs, []);
  assert.ok(doc.createdAt instanceof Date);
});

test("required fields are enforced", async () => {
  const required = ["payment", "booking", "user", "paymentType", "invoiceNumber", "amount"];
  await assert.rejects(BkashPayment.create({}), (error: { errors?: Record<string, unknown> }) => {
    const missing = Object.keys(error.errors ?? {}).sort();
    assert.deepEqual(missing, [...required].sort());
    return true;
  });
});

test("invalid enum values are rejected (status, paymentType, reviewReason)", async () => {
  await assert.rejects(BkashPayment.create(validRecord({ status: "Paid" })), /status/);
  await assert.rejects(BkashPayment.create(validRecord({ paymentType: "Tip" })), /paymentType/);
  await assert.rejects(BkashPayment.create(validRecord({ reviewReason: "WHATEVER" })), /reviewReason/);
});

test("P2-T5: zero, negative and non-finite amounts are rejected", async () => {
  for (const amount of [0, -5, Number.POSITIVE_INFINITY, Number.NaN]) {
    await assert.rejects(BkashPayment.create(validRecord({ amount })), /amount/, `amount ${amount} should be rejected`);
  }
});

test("P2-T1: invoiceNumber is unique", async () => {
  const invoiceNumber = "INV-DUP-1";
  await BkashPayment.create(validRecord({ invoiceNumber }));
  await assert.rejects(BkashPayment.create(validRecord({ invoiceNumber })), isDuplicateKeyError);
});

test("P2-T1: one gateway record per Payment", async () => {
  const payment = new Types.ObjectId();
  await BkashPayment.create(validRecord({ payment }));
  await assert.rejects(BkashPayment.create(validRecord({ payment })), isDuplicateKeyError);
});

test("P2-T3: records without bkashPaymentId / trxId (missing or null) never collide", async () => {
  await BkashPayment.create(validRecord());
  await BkashPayment.create(validRecord());
  await BkashPayment.create(validRecord({ bkashPaymentId: null, trxId: null }));
  await BkashPayment.create(validRecord({ bkashPaymentId: null, trxId: null }));
});

test("P2-T2: bkashPaymentId and trxId are unique when present", async () => {
  await BkashPayment.create(validRecord({ bkashPaymentId: "TR001", trxId: "TRX001" }));
  await assert.rejects(BkashPayment.create(validRecord({ bkashPaymentId: "TR001" })), isDuplicateKeyError);
  await assert.rejects(BkashPayment.create(validRecord({ trxId: "TRX001" })), isDuplicateKeyError);
});

test("P2-T4: update validators reject invalid status when runValidators is used", async () => {
  const doc = await BkashPayment.create(validRecord());
  await assert.rejects(
    BkashPayment.findOneAndUpdate({ _id: doc._id }, { $set: { status: "Paid" } }, { runValidators: true }),
    /status/
  );
});

test("indexes: expected unique and partial indexes exist", async () => {
  const indexes = await BkashPayment.collection.indexes();
  const byKey = (field: string) => indexes.find((index) => Object.keys(index.key).join(",") === field);
  assert.equal(byKey("invoiceNumber")?.unique, true);
  assert.equal(byKey("payment")?.unique, true);
  assert.deepEqual(byKey("bkashPaymentId")?.partialFilterExpression, { bkashPaymentId: { $type: "string" } });
  assert.deepEqual(byKey("trxId")?.partialFilterExpression, { trxId: { $type: "string" } });
  for (const compound of ["status,createdAt", "status,bookingApplied", "booking,paymentType,status", "needsManualReview"]) {
    assert.ok(byKey(compound), `missing index ${compound}`);
  }
});
