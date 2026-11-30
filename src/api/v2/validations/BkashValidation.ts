import { z } from "zod";

// P3-T4/T5: ids must be ObjectId strings; objects such as {"$gt": ""} are rejected before any query
const objectId = z.string().regex(/^[a-f\d]{24}$/i);

// an empty promocode means "no promocode"
const optionalPromocode = z.preprocess(
  (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
  z.string().trim().min(1).max(50).optional()
);

export const BkashAdvancePaymentValidation = () =>
  z.object({
    bookingId: objectId,
    promocode: optionalPromocode,
  });

export const BkashExtendPaymentValidation = () =>
  z.object({
    bookingId: objectId,
    package: objectId,
  });

export const BkashDuePaymentValidation = () =>
  z.object({
    bookingId: objectId,
  });

export const bkashCallbackStatus = ["success", "failure", "cancel"] as const;
export type BkashCallbackStatus = (typeof bkashCallbackStatus)[number];

// P4-T8: bKash redirect parameters; arrays/objects/unknown statuses are rejected (same paymentID rule as the gateway).
// `signature` is bKash's HMAC over the query (docs 2026-09): we capture it when present so the service can verify the
// redirect belongs to a payment we actually created. Missing signature degrades safely (still cross-checked with execute/query).
export const BkashCallbackValidation = () =>
  z.object({
    paymentID: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
    status: z.enum(bkashCallbackStatus),
    signature: z.string().min(1).max(256).optional(),
    apiVersion: z.string().min(1).max(10).optional(),
  });
