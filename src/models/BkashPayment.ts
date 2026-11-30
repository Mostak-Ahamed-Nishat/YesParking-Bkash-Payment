import { Schema, model, Document, Types } from "mongoose";

export const bkashPaymentStatus = ["Initiated", "Processing", "Completed", "Failed", "Cancelled", "Expired"] as const;
export const bkashReviewReason = [
  "BOOKING_STATE_CHANGED",
  "DUPLICATE",
  "AMOUNT_MISMATCH",
  "APPLY_FAILED",
  // bKash confirmed payment for a record we had already closed
  "PAID_AFTER_CLOSE",
  // execute was sent but bKash never gave a definitive answer within the resolve window
  "UNRESOLVED",
] as const;
// same strings as the existing Payment.paymentType enum
export const bkashPaymentType = ["Advance Payment", "Extension Payment", "Due Payment"] as const;

export type BkashPaymentStatus = (typeof bkashPaymentStatus)[number];
export type BkashReviewReason = (typeof bkashReviewReason)[number];
export type BkashPaymentType = (typeof bkashPaymentType)[number];

export interface IBkashLog {
  step: string;
  at: Date;
  response?: object;
  error?: string;
}

/**
 * Gateway-side record of one bKash payment. The business record stays in the existing Payment model;
 * this holds what Payment cannot: bKash ids, processing lease, booking-apply state and review flags.
 */
export interface IBkashPayment extends Document {
  payment: Types.ObjectId;
  booking: Types.ObjectId;
  user: Types.ObjectId;
  paymentType: BkashPaymentType;
  invoiceNumber: string;
  amount: number;
  bkashPaymentId?: string;
  bkashURL?: string;
  trxId?: string;
  /** bKash-issued signature on the create response; compared against the redirect's signature (P4-T9) */
  expectedSignature?: string;
  /** audit trail (reported by execute/query): which wallet actually paid */
  payerAccount?: string;
  /** Extension Payment: the package paid for (compared with booking.requestedExtendPackage before applying) */
  extendPackage?: Types.ObjectId;
  /** set once, atomically, before the only execute call ever sent for this payment */
  executeSentAt?: Date;
  /** a success redirect arrived while another processor held the record: the user has approved */
  callbackSuccessAt?: Date;
  status: BkashPaymentStatus;
  lockedUntil?: Date;
  bookingApplied: boolean;
  applyAttempts: number;
  applyError?: string;
  needsManualReview: boolean;
  reviewReason?: BkashReviewReason;
  logs: IBkashLog[];
  createdAt: Date;
  updatedAt: Date;
}

const BkashLogSchema = new Schema<IBkashLog>(
  {
    step: {
      type: String,
      required: true,
    },
    at: {
      type: Date,
      default: Date.now,
    },
    // redacted gateway payload only (never request headers or credentials)
    response: {
      type: Object,
    },
    error: {
      type: String,
    },
  },
  { _id: false }
);

const BkashPaymentSchema = new Schema<IBkashPayment>(
  {
    payment: {
      type: Schema.Types.ObjectId,
      required: true,
      ref: "Payment",
    },
    booking: {
      type: Schema.Types.ObjectId,
      required: true,
      ref: "Booking",
    },
    user: {
      type: Schema.Types.ObjectId,
      required: true,
      ref: "User",
      index: true,
    },
    paymentType: {
      type: String,
      enum: bkashPaymentType,
      required: true,
    },
    invoiceNumber: {
      type: String,
      required: true,
    },
    amount: {
      type: Number,
      required: true,
      min: 0.01,
      validate: {
        validator: Number.isFinite,
        message: "amount must be a finite number",
      },
    },
    bkashPaymentId: {
      type: String,
    },
    bkashURL: {
      type: String,
    },
    trxId: {
      type: String,
    },
    expectedSignature: {
      type: String,
    },
    payerAccount: {
      type: String,
    },
    extendPackage: {
      type: Schema.Types.ObjectId,
    },
    executeSentAt: {
      type: Date,
    },
    callbackSuccessAt: {
      type: Date,
    },
    status: {
      type: String,
      enum: bkashPaymentStatus,
      required: true,
      default: "Initiated",
    },
    lockedUntil: {
      type: Date,
    },
    bookingApplied: {
      type: Boolean,
      required: true,
      default: false,
    },
    applyAttempts: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
    applyError: {
      type: String,
    },
    needsManualReview: {
      type: Boolean,
      required: true,
      default: false,
    },
    reviewReason: {
      type: String,
      enum: bkashReviewReason,
    },
    logs: {
      type: [BkashLogSchema],
      default: [],
    },
  },
  {
    timestamps: true,
  }
);

// P2-T1: one gateway record per payment / invoice
BkashPaymentSchema.index({ invoiceNumber: 1 }, { unique: true });
BkashPaymentSchema.index({ payment: 1 }, { unique: true });
// P2-T2/T3: partial (not sparse) so records without these ids never collide on null
BkashPaymentSchema.index({ bkashPaymentId: 1 }, { unique: true, partialFilterExpression: { bkashPaymentId: { $type: "string" } } });
BkashPaymentSchema.index({ trxId: 1 }, { unique: true, partialFilterExpression: { trxId: { $type: "string" } } });
// reconcile scans, apply retries, duplicate / double-tap checks, operations queries
BkashPaymentSchema.index({ status: 1, createdAt: 1 });
// reconcile batches rotate by least recently checked
BkashPaymentSchema.index({ status: 1, updatedAt: 1 });
BkashPaymentSchema.index({ status: 1, bookingApplied: 1 });
BkashPaymentSchema.index({ booking: 1, paymentType: 1, status: 1 });
BkashPaymentSchema.index({ needsManualReview: 1 });

export const BkashPayment = model<IBkashPayment>("BkashPayment", BkashPaymentSchema);
