import { z } from "zod";
import bkashConfig from "../../../config/bkash";
import { SUCCESS_CODE } from "../types/bkashTypes";

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// T8: only redirect users to bKash's own https pages
const isTrustedBkashUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname.endsWith(bkashConfig.trustedHostSuffix);
  } catch {
    return false;
  }
};

// bKash sends amounts as strings; accept numbers too and normalise
const amountSchema = z.union([z.string(), z.number()]).transform(String);

// T7: every response is parsed; anything that does not match can never become "ok"
export const tokenResponseSchema = z.object({
  statusCode: z.literal(SUCCESS_CODE),
  id_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.coerce.number().int().positive(),
});

// the docs spell the URL field both "bkashURL" (sample) and "bKashURL" (field table)
export const createResponseSchema = z.preprocess(
  (data) => (isRecord(data) ? { ...data, bkashURL: data.bkashURL ?? data.bKashURL } : data),
  z.object({
    paymentId: z.string().min(1),
    bkashURL: z.string().refine(isTrustedBkashUrl, "untrusted bkashURL"),
    transactionStatus: z.string().optional(),
    // bKash v2 signs the callback; when the sample includes it, keep it for callback verification (P4-T9)
    signature: z.string().min(1).max(256).optional(),
  })
);

export const executeResponseSchema = z.object({
  paymentId: z.string().min(1),
  trxId: z.string().min(1),
  transactionStatus: z.string().min(1),
  amount: amountSchema,
  merchantInvoiceNumber: z.string().min(1),
  // audit trail: which wallet actually paid (captured so support can trace disputes and we can detect
  // reuse of one wallet across many users)
  payerAccount: z.string().max(50).optional(),
  payerReference: z.string().max(255).optional(),
  currency: z.string().max(10).optional(),
});

export const queryResponseSchema = z.object({
  paymentId: z.string().min(1),
  transactionStatus: z.string().min(1),
  trxId: z.string().optional(),
  amount: amountSchema.optional(),
  // the query API names this field "merchantInvoice" (create/execute use "merchantInvoiceNumber")
  merchantInvoice: z.string().optional(),
  verificationStatus: z.string().optional(),
  payerAccount: z.string().max(50).optional(),
});

export type TokenResponse = z.infer<typeof tokenResponseSchema>;
export type CreatePaymentData = z.infer<typeof createResponseSchema>;
export type ExecutePaymentData = z.infer<typeof executeResponseSchema>;
export type QueryPaymentData = z.infer<typeof queryResponseSchema>;
