import crypto from "crypto";
import { FilterQuery, Types } from "mongoose";
import { translate } from "../../../lib/translateHelper";
import { logger } from "../../../lib/logger";
import { Booking, IBooking } from "../../../models/Booking";
import { IUser, User } from "../../../models/User";
import { ParkingSpace } from "../../../models/ParkingSpace";
import { Payment } from "../../../models/Payment";
import {
  BkashPayment,
  BkashPaymentStatus,
  BkashPaymentType,
  BkashReviewReason,
  IBkashLog,
  IBkashPayment,
} from "../../../models/BkashPayment";
import CustomValidationError from "../../../utils/CustomValidationError";
import generateRandomTransactionId from "../../../utils/TransactionIdUtils";
import bkashConfig from "../../../config/bkash";
import BkashGatewayService, { GatewayOutcome } from "./BkashGatewayService";
import PromoCodeService from "./PromoCodeService";
import BookingService from "./BookingService";
import { BkashCallbackStatus } from "../validations/BkashValidation";

export type InitResult =
  | { redirect: "paymentGateway"; redirectGatewayURL: string }
  | { redirect: "bookingDetails"; booking: object };

export type ProcessResult = "success" | "failed" | "pending";
export type CallbackResult = ProcessResult | "cancel";
/** callback: the user just approved on bKash (execute first); reconcile: no callback seen (query only) */
export type ProcessMode = "callback" | "reconcile";
type QueryVerdict = ProcessResult | "open";

export interface ReconcileSummary {
  reconciled: Record<ProcessResult, number>;
  unresolved: number;
  expired: number;
  applyRetried: number;
  applyExhausted: number;
}

/** Verified bKash data a completion is based on (from execute or query). */
interface CompletionData {
  trxId: string;
  amount?: string;
  invoiceNumber?: string;
  /** audit: which wallet paid (captured when bKash reports it) */
  payerAccount?: string;
}

type ClosedStatus = Extract<BkashPaymentStatus, "Failed" | "Cancelled" | "Expired">;

interface StartContext {
  user: IUser;
  booking: IBooking;
  paymentType: BkashPaymentType;
  amount: number;
  discountAmount?: number;
  promoCode?: string;
  extendPackage?: Types.ObjectId;
}

const MAX_LOGS = 50;
const FULL_DISCOUNT_PERCENT = 100;
const PAYER_REFERENCE_FALLBACK = "yesparking";
const COMPLETED = "Completed";
// execute rejections meaning "already executed" (ARCHITECTURE §8): never proof that the money did not move
const EXECUTE_ALREADY_DONE = new Set(["2062", "2068", "2117", "2119"]);
// query statuses that definitively end a payment without payment, and the record status they close it with
const BKASH_CLOSED_STATUS_OF: Partial<Record<string, ClosedStatus>> = { Failed: "Failed", Cancelled: "Cancelled", Expired: "Expired" };

// Payment (existing model) status for each closed BkashPayment status (ARCHITECTURE §5.3)
const PAYMENT_STATUS_OF: Record<ClosedStatus, string> = { Failed: "Failed", Cancelled: "Cancelled", Expired: "Failed" };

const RESULT_OF: Record<BkashPaymentStatus, CallbackResult> = {
  Initiated: "pending",
  Processing: "pending",
  Completed: "success",
  Failed: "failed",
  Cancelled: "cancel",
  Expired: "failed",
};

// P3-T9: one rounding rule for every amount
const roundMoney = (value: number): number => Math.round(value * 100) / 100;

// P4-T5: money is compared in whole poisha, never as floats
const toCents = (value: number | string | undefined): number => Math.round(Number(value) * 100);

// P3-T11: bKash pre-fills the wallet number from payerReference; keep digits and "+" only
const toPayerReference = (mobileNumber: string | undefined): string =>
  (mobileNumber ?? "").replace(/[^0-9+]/g, "").slice(0, 50) || PAYER_REFERENCE_FALLBACK;

const buildLog = (step: string, result: GatewayOutcome<unknown>): IBkashLog => ({
  step,
  at: new Date(),
  ...(result.raw ? { response: result.raw } : {}),
  ...(result.outcome === "unknown" ? { error: result.error } : {}),
  ...(result.outcome === "failed" ? { error: `${result.code}: ${result.message}` } : {}),
});

// P2-T6: logs stay bounded
const pushLog = (entry: IBkashLog) => ({ $push: { logs: { $each: [entry], $slice: -MAX_LOGS } } });

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const leaseUntil = (): Date => new Date(Date.now() + bkashConfig.claimLeaseMs);

const notFound = (): CustomValidationError => new CustomValidationError(translate("common.notFound"));

/**
 * P3-T8: user-facing errors (CustomValidationError) pass through; anything else is logged
 * server-side and replaced by the generic message, so internals never reach the client.
 */
const runUserAction = async <T>(action: string, fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof CustomValidationError) throw error;
    logger.error({ action, error: error instanceof Error ? error.message : String(error) }, "[bkash] unexpected error");
    throw new CustomValidationError(translate("common.faild"));
  }
};

/**
 * bKash payment flows for Yes Parking. Mirrors the SSLCommerz rules of the existing services,
 * without modifying them.
 */
class BkashPaymentService {
  /**
   * Starts a bKash advance payment for a booked parking slot.
   * Rules copied from api/v2/services/OnlinePaymentService.initAdvanceParkingPayment.
   *
   * @param {string} userId - authenticated user id
   * @param {string} bookingId - booking to pay for
   * @param {string} [promocode] - optional promo code
   * @return {Promise<InitResult>} bKash page URL, or booking details when a 100% promo needs no payment
   */
  public static async initAdvancePayment(userId: string, bookingId: string, promocode?: string): Promise<InitResult> {
    return runUserAction("initAdvancePayment", async () => {
      // P3-T1: the booking must belong to this user
      const booking = await Booking.findOne({ _id: bookingId, user: userId, bookingStatus: "Booked" });
      if (!booking) throw notFound();
      const user = await this.findUser(userId);

      const totalAmount = booking.package.price;
      let discountAmount = 0;
      if (promocode) {
        // promo data is admin-entered: clamp to 0..100 so a bad value can never raise the price
        const rawPercentage = await PromoCodeService.applyPromocode(promocode, bookingId);
        const discountPercentage = Number.isFinite(rawPercentage) ? Math.min(Math.max(rawPercentage, 0), FULL_DISCOUNT_PERCENT) : 0;
        if (discountPercentage >= FULL_DISCOUNT_PERCENT) {
          return this.checkinWithFullDiscount(userId, booking, totalAmount, promocode);
        }
        discountAmount = roundMoney((totalAmount * discountPercentage) / 100);
      }

      const amount = roundMoney(totalAmount - discountAmount);
      if (!(amount > 0)) throw notFound();
      return this.startGatewayPayment({
        user,
        booking,
        paymentType: "Advance Payment",
        amount,
        discountAmount,
        promoCode: promocode,
      });
    });
  }

  /**
   * Starts a bKash payment to extend a checked-in booking with a minute package.
   * Rules copied from api/v2/services/BookingService.initiateExtendRequestByUser.
   *
   * @param {string} userId - authenticated user id
   * @param {string} bookingId - checked-in booking
   * @param {string} packageId - extension package of the same parking space
   * @return {Promise<InitResult>} bKash page URL
   */
  public static async initExtendPayment(userId: string, bookingId: string, packageId: string): Promise<InitResult> {
    return runUserAction("initExtendPayment", async () => {
      const booking = await Booking.findOne({ _id: bookingId, user: userId, bookingStatus: "Checkin" });
      if (!booking) throw notFound();
      if (booking.package.durationType !== "Minute") {
        throw new CustomValidationError(translate("validationError.booking.extendNotPossible"));
      }
      const parkingSpace = await ParkingSpace.findOne(
        { _id: booking.parkingSpace, "packages._id": packageId },
        { parkingArea: 1, address: 1, "packages.$": 1 }
      );
      const selectedPackage = parkingSpace?.packages[0];
      if (!selectedPackage) throw new CustomValidationError(translate("validationError.booking.invalidPackage"));
      if (selectedPackage.parkingCategory !== booking.vehicleType) {
        throw new CustomValidationError(translate("validationError.booking.vehicleTypeAndPackageMismatch"));
      }
      if (selectedPackage.durationType !== "Minute") {
        throw new CustomValidationError(translate("validationError.booking.invalidPackage"));
      }

      // P3-T10: write only if the booking is still this user's checked-in booking
      const updatedBooking = await Booking.findOneAndUpdate(
        { _id: bookingId, user: userId, bookingStatus: "Checkin" },
        {
          $set: {
            requestedExtendPackage: { package: selectedPackage, amount: selectedPackage.price, createdAt: new Date() },
          },
        },
        { new: true }
      );
      if (!updatedBooking) throw notFound();

      const user = await this.findUser(userId);
      return this.startGatewayPayment({
        user,
        booking: updatedBooking,
        paymentType: "Extension Payment",
        amount: roundMoney(selectedPackage.price),
        extendPackage: new Types.ObjectId(packageId),
      });
    });
  }

  /**
   * Starts a bKash payment for an outstanding due amount.
   * Rules copied from api/v2/services/OnlinePaymentService.initDuePayment.
   *
   * @param {string} userId - authenticated user id
   * @param {string} bookingId - booking with a due amount
   * @return {Promise<InitResult>} bKash page URL
   */
  public static async initDuePayment(userId: string, bookingId: string): Promise<InitResult> {
    return runUserAction("initDuePayment", async () => {
      const booking = await Booking.findOne({ _id: bookingId, user: userId, hasDue: true, dueAmount: { $gt: 0 } });
      if (!booking || !booking.dueAmount) throw notFound();
      const user = await this.findUser(userId);
      return this.startGatewayPayment({
        user,
        booking,
        paymentType: "Due Payment",
        amount: roundMoney(booking.dueAmount),
      });
    });
  }

  /**
   * Shared start flow (DRY for all payment types): reuse a fresh identical payment (P3-T6), otherwise
   * create Payment -> BkashPayment -> bKash payment, compensating on any failure (P3-T7).
   */
  private static async startGatewayPayment(context: StartContext): Promise<InitResult> {
    const { user, booking, paymentType, amount } = context;

    const reusable = await BkashPayment.findOne({
      user: user._id,
      booking: booking._id,
      paymentType,
      amount,
      // an extension is reused only for the same package (another package = another payment)
      ...(context.extendPackage ? { extendPackage: context.extendPackage } : {}),
      status: "Initiated",
      bkashURL: { $type: "string" },
      createdAt: { $gt: new Date(Date.now() - bkashConfig.reuseUrlWindowMs) },
    }).sort({ createdAt: -1 });
    if (reusable?.bkashURL) return { redirect: "paymentGateway", redirectGatewayURL: reusable.bkashURL };

    const transactionId = await generateRandomTransactionId();
    const payment = await Payment.create({
      user: user._id,
      booking: booking._id,
      transactionId,
      amount,
      discountAmount: context.discountAmount,
      paymentStatus: "Initiated",
      paymentType,
      paymentMethod: "Bkash",
      promoCode: context.promoCode,
    });

    let record;
    try {
      record = await BkashPayment.create({
        payment: payment._id,
        booking: booking._id,
        user: user._id,
        paymentType,
        invoiceNumber: transactionId,
        amount,
        extendPackage: context.extendPackage,
      });
    } catch (error) {
      await this.closePayment(payment._id, "Failed");
      throw error;
    }

    let result: GatewayOutcome<{ paymentId: string; bkashURL: string; signature?: string }>;
    try {
      result = await BkashGatewayService.createPayment({
        amount,
        invoiceNumber: transactionId,
        payerReference: toPayerReference(user.mobileNumber),
      });
    } catch (error) {
      // configuration / input error: nothing was sent to bKash
      await this.closeRecord({ _id: record._id, status: "Initiated" }, "Failed", { step: "create", at: new Date(), error: errorMessage(error) });
      throw error;
    }

    if (result.outcome !== "ok") {
      // "unknown" on create is safe to fail: no money can move without the user completing the bKash page and our execute
      await this.closeRecord({ _id: record._id, status: "Initiated" }, "Failed", buildLog("create", result));
      throw new CustomValidationError(translate("common.faild"));
    }

    await BkashPayment.updateOne(
      { _id: record._id, status: "Initiated" },
      {
        $set: {
          bkashPaymentId: result.data.paymentId,
          bkashURL: result.data.bkashURL,
          // P4-T9: stored for the callback to verify the redirect actually came from bKash for this payment
          ...(result.data.signature ? { expectedSignature: result.data.signature } : {}),
        },
        ...pushLog(buildLog("create", result)),
      },
      { runValidators: true }
    );
    logger.info({ invoiceNumber: transactionId, bkashPaymentId: result.data.paymentId, paymentType }, "[bkash] payment started");
    return { redirect: "paymentGateway", redirectGatewayURL: result.data.bkashURL };
  }

  /** 100% promo: no money involved, same behaviour as the existing SSLCommerz flow. */
  private static async checkinWithFullDiscount(
    userId: string,
    booking: IBooking,
    discountAmount: number,
    promoCode: string
  ): Promise<InitResult> {
    await Payment.create({
      user: userId,
      booking: booking._id,
      transactionId: await generateRandomTransactionId(),
      amount: 0,
      discountAmount,
      paymentStatus: "Completed",
      paymentType: "Advance Payment",
      promoCode,
    });
    const checkedIn = await BookingService.checkinByUser(userId, booking._id, discountAmount);
    return {
      redirect: "bookingDetails",
      booking: { ...checkedIn.toObject(), parkingSpace: undefined, vehicle: undefined, createdBy: undefined },
    };
  }

  private static async findUser(userId: string): Promise<IUser> {
    const user = await User.findById(userId);
    if (!user) throw notFound();
    return user;
  }

  /**
   * Handles the browser returning from bKash (GET callbackURL?paymentID&status&signature).
   * `status` is trusted only to close an unpaid payment; success is decided by execute/query alone (P4-T1).
   * `signature`, when present, is verified against the one bKash issued on create (P4-T9) so a redirect
   * forged for a paymentID the attacker does not own cannot flip our record.
   *
   * @param {string} paymentId - bKash paymentID from the redirect (already validated)
   * @param {BkashCallbackStatus} status - status reported in the redirect
   * @param {string} [signature] - optional signature from the redirect, verified when present
   * @return {Promise<{ result: CallbackResult; transactionId?: string }>} page to show and our invoice number, when known
   */
  public static async handleCallback(
    paymentId: string,
    status: BkashCallbackStatus,
    signature?: string
  ): Promise<{ result: CallbackResult; transactionId?: string }> {
    // P4-T9: forged redirects (no signature, or a mismatched one) never change any record.
    // We look the record up by id only and check the signature in constant time; a `success` with a bad
    // signature is treated as "no signal" and shown the current state, not completed.
    const signatureOk = await this.verifyCallbackSignature(paymentId, signature);
    if (!signatureOk) {
      logger.warn({ paymentId, status, hasSignature: Boolean(signature) }, "[bkash] callback signature mismatch, ignored");
      return this.currentResult(paymentId);
    }

    if (status !== "success") {
      // only an unprocessed payment can be closed by the redirect
      const closedStatus = status === "cancel" ? "Cancelled" : "Failed";
      const closed = await this.closeRecord({ bkashPaymentId: paymentId, status: "Initiated" }, closedStatus, {
        step: `callback.${status}`,
        at: new Date(),
      });
      if (closed) return { result: RESULT_OF[closedStatus], transactionId: closed.invoiceNumber };
      return this.currentResult(paymentId);
    }

    const record = await this.claim({ bkashPaymentId: paymentId });
    if (!record) {
      // P5-T12: the user approved while another processor (usually the cron) held the record; the next
      // reconcile run then prefers execute over waiting for query
      await BkashPayment.updateOne(
        { bkashPaymentId: paymentId, status: { $in: ["Initiated", "Processing"] }, callbackSuccessAt: { $exists: false } },
        { $set: { callbackSuccessAt: new Date() } }
      );
      // P4-T2: claim lost = already handled or being handled; show its current state
      return this.currentResult(paymentId);
    }
    return { result: await this.processPayment(record), transactionId: record.invoiceNumber };
  }

  /**
   * Opportunistic callback signature verification (P4-T9).
   *
   * Strict contract:
   * - record not found           -> reject (nothing to compare against)
   * - stored and received both   -> timing-safe compare; equal -> accept, else reject
   * - stored present, received missing   -> reject (attacker cannot strip the signature off a real redirect)
   * - stored missing, received present   -> accept (older records pre-date signature capture)
   * - both missing               -> accept, logged as a residual
   */
  private static async verifyCallbackSignature(paymentId: string, received?: string): Promise<boolean> {
    const record = await BkashPayment.findOne({ bkashPaymentId: paymentId }, { expectedSignature: 1 });
    if (!record) return false;
    const stored = record.expectedSignature;
    if (!stored && !received) return true;
    if (stored && !received) return false;
    if (!stored && received) return true;
    const a = Buffer.from(stored as string, "utf8");
    const b = Buffer.from(received as string, "utf8");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  /**
   * Resolves a claimed (Processing) record with bKash. Shared by the callback and the reconcile cron.
   * execute is sent at most once per payment, ever (P4-T14); every other run only queries (P4-T3/T4).
   *
   * Tokenized Checkout v2 "sale" intent only reports two transactionStatus values
   * (`Initiated`, `Completed` — developer.bka.sh): there is no "authorized but not executed" state.
   * So we execute only when the user's browser proved they approved (callback or callbackSuccessAt);
   * otherwise query-only is enough (`Completed` -> finalize, anything else -> try again later).
   *
   * @param {IBkashPayment} record - record claimed by this process
   * @return {Promise<ProcessResult>} final outcome, or "pending" when bKash's answer is still unclear
   */
  public static async processPayment(record: IBkashPayment, mode: ProcessMode = "callback"): Promise<ProcessResult> {
    try {
      if (!record.bkashPaymentId) throw new Error("record has no bkashPaymentId");
      // Approval proof: direct callback (mode === "callback") OR a success redirect seen while another
      // processor held the record (callbackSuccessAt). No approval -> never execute, only query.
      const approved = mode === "callback" || Boolean(record.callbackSuccessAt);

      if (approved) {
        let executeRejected = false;
        // P5-T10: mark only with a token in hand, so "execute sent" means the request really goes out
        const sending = !record.executeSentAt && (await this.hasToken()) && (await this.markExecuteSent(record));
        if (sending) {
          const executed = await BkashGatewayService.executePayment(record.bkashPaymentId);
          await this.addLog(record._id, buildLog("execute", executed));
          if (executed.outcome === "ok" && executed.data.transactionStatus === COMPLETED) {
            const { trxId, amount, merchantInvoiceNumber, payerAccount } = executed.data;
            return await this.finalize(
              record,
              { trxId, amount, invoiceNumber: merchantInvoiceNumber, payerAccount },
              executed.raw
            );
          }
          executeRejected = executed.outcome === "failed" && !EXECUTE_ALREADY_DONE.has(executed.code);
        }
        const verdict = await this.querySettle(record, record.bkashPaymentId, executeRejected);
        if (verdict !== "open") return verdict;
      } else {
        // reconcile without an approval proof: safe query-only pass
        const verdict = await this.querySettle(record, record.bkashPaymentId, false);
        if (verdict !== "open") return verdict;
      }
    } catch (error) {
      logger.error({ invoiceNumber: record.invoiceNumber, error: errorMessage(error) }, "[bkash] process payment error");
    }
    await this.release(record);
    return "pending";
  }

  /**
   * Queries bKash and settles the record when the answer is definitive.
   * Closed as Failed only when money did not move: bKash reports the payment closed, or the only execute
   * ever sent was refused and bKash definitively reports it as not completed.
   *
   * @return {Promise<QueryVerdict>} settled result or "open" (nothing definitive yet)
   */
  private static async querySettle(record: IBkashPayment, paymentId: string, executeRejected: boolean): Promise<QueryVerdict> {
    const queried = await BkashGatewayService.queryPayment(paymentId);
    await this.addLog(record._id, buildLog("query", queried));
    if (queried.outcome !== "ok") return "open";
    const { transactionStatus, trxId, amount, merchantInvoice, payerAccount } = queried.data;
    if (transactionStatus === COMPLETED && trxId) {
      return this.finalize(record, { trxId, amount, invoiceNumber: merchantInvoice, payerAccount }, queried.raw);
    }
    const closedStatus = BKASH_CLOSED_STATUS_OF[transactionStatus] ?? (executeRejected ? "Failed" : undefined);
    if (closedStatus) {
      await this.closeRecord({ _id: record._id, status: "Processing" }, closedStatus);
      return "failed";
    }
    return "open";
  }

  /**
   * One reconcile cron tick: resolve payments whose callback never came, expire payments that can no longer
   * be paid, retry booking actions that failed. Each step handles its records independently (P5-T7).
   *
   * @return {Promise<ReconcileSummary>} counts for the tick summary log
   */
  public static async reconcile(): Promise<ReconcileSummary> {
    // gateway work needs bKash; expiry and apply retries do not
    const unresolved = await this.flagUnresolved();
    const reconciled = bkashConfig.isConfigured ? await this.reconcilePending() : { success: 0, failed: 0, pending: 0 };
    const expired = await this.expireStale();
    const { applyRetried, applyExhausted } = await this.retryUnapplied();
    return { reconciled, unresolved, expired, applyRetried, applyExhausted };
  }

  /** P5-T13: executed long ago and bKash still has no definitive answer -> human check, polling stops. */
  private static async flagUnresolved(): Promise<number> {
    const flagged = await BkashPayment.updateMany(
      {
        status: { $in: ["Initiated", "Processing"] },
        needsManualReview: false,
        executeSentAt: { $lt: new Date(Date.now() - bkashConfig.unresolvedMaxAgeMs) },
        lockedUntil: { $not: { $gt: new Date() } },
      },
      { $set: { needsManualReview: true, reviewReason: "UNRESOLVED" } },
      { runValidators: true }
    );
    if (flagged.modifiedCount > 0) logger.warn({ count: flagged.modifiedCount }, "[bkash] executed payment unresolved, needs manual review");
    return flagged.modifiedCount;
  }

  /** Resolves payments older than the minimum age that no callback finished (closed browser, timeouts). */
  private static async reconcilePending(): Promise<Record<ProcessResult, number>> {
    const now = Date.now();
    const candidates = await BkashPayment.find(
      {
        bkashPaymentId: { $type: "string" },
        needsManualReview: false,
        createdAt: { $lte: new Date(now - bkashConfig.reconcileMinAgeMs) },
        $and: [
          { $or: [{ status: "Initiated" }, { status: "Processing", lockedUntil: { $not: { $gt: new Date(now) } } }] },
          // P5-T4: once an execute was sent, keep asking bKash however old the payment is
          { $or: [{ createdAt: { $gte: new Date(now - bkashConfig.reconcileMaxAgeMs) } }, { executeSentAt: { $exists: true } }] },
        ],
      },
      { _id: 1 }
    )
      // least recently checked first: abandoned payments rotate instead of starving newer ones
      .sort({ updatedAt: 1 })
      .limit(bkashConfig.reconcileBatchSize);

    const counts: Record<ProcessResult, number> = { success: 0, failed: 0, pending: 0 };
    for (const candidate of candidates) {
      try {
        // P5-T2: another instance or a callback may have taken it meanwhile
        const record = await this.claim({ _id: candidate._id });
        if (record) counts[await this.processPayment(record, "reconcile")]++;
      } catch (error) {
        logger.error({ recordId: String(candidate._id), error: errorMessage(error) }, "[bkash] reconcile record error");
      }
    }
    return counts;
  }

  /** Closes payments that can no longer be paid and on which no execute was ever sent (no money moved). */
  private static async expireStale(): Promise<number> {
    const now = Date.now();
    const freeLease = { $or: [{ status: "Initiated" }, { status: "Processing", lockedUntil: { $not: { $gt: new Date(now) } } }] };
    const stale = await BkashPayment.find(
      {
        executeSentAt: { $exists: false },
        $or: [
          { createdAt: { $lt: new Date(now - bkashConfig.reconcileMaxAgeMs) }, ...freeLease },
          // P5-T5: never reached bKash
          { bkashPaymentId: { $exists: false }, status: "Initiated", createdAt: { $lt: new Date(now - bkashConfig.orphanMaxAgeMs) } },
        ],
      },
      { _id: 1, status: 1 }
    ).limit(bkashConfig.reconcileBatchSize);

    let expired = 0;
    for (const record of stale) {
      try {
        // the filter repeats the conditions, so a record claimed or executed meanwhile is left alone
        const closed = await this.closeRecord(
          { _id: record._id, status: record.status, executeSentAt: { $exists: false }, lockedUntil: { $not: { $gt: new Date() } } },
          "Expired",
          { step: "expire", at: new Date() }
        );
        if (closed) expired++;
      } catch (error) {
        logger.error({ recordId: String(record._id), error: errorMessage(error) }, "[bkash] expire record error");
      }
    }
    return expired;
  }

  /** P5-T6: retries booking actions that threw; gives up to manual review after maxApplyAttempts. */
  private static async retryUnapplied(): Promise<{ applyRetried: number; applyExhausted: number }> {
    const unapplied = { status: COMPLETED, bookingApplied: false, needsManualReview: false };
    const exhausted = await BkashPayment.updateMany(
      { ...unapplied, applyAttempts: { $gte: bkashConfig.maxApplyAttempts }, lockedUntil: { $not: { $gt: new Date() } } },
      { $set: { needsManualReview: true, reviewReason: "APPLY_FAILED" } },
      { runValidators: true }
    );
    if (exhausted.modifiedCount > 0) {
      logger.warn({ count: exhausted.modifiedCount }, "[bkash] booking action gave up, needs manual review");
    }

    const retry = await BkashPayment.find({ ...unapplied, applyAttempts: { $lt: bkashConfig.maxApplyAttempts } }, { _id: 1 })
      .sort({ updatedAt: 1 })
      .limit(bkashConfig.reconcileBatchSize);
    let applyRetried = 0;
    for (const record of retry) {
      // never throws; takes its own lease, so a running callback is not disturbed
      if (await this.applyBookingAction(record._id)) applyRetried++;
    }
    return { applyRetried, applyExhausted: exhausted.modifiedCount };
  }

  /**
   * P4-T14: true only for the single caller that records the execute attempt. Fenced by the lease
   * (P5-T11): a processor whose lease expired, or whose record was closed meanwhile, never executes.
   */
  private static async markExecuteSent(record: IBkashPayment): Promise<boolean> {
    const marked = await BkashPayment.updateOne(
      { _id: record._id, status: "Processing", lockedUntil: record.lockedUntil, executeSentAt: { $exists: false } },
      { $set: { executeSentAt: new Date() } }
    );
    return marked.modifiedCount === 1;
  }

  private static async hasToken(): Promise<boolean> {
    return (await BkashGatewayService.checkToken()).outcome === "ok";
  }

  /**
   * Marks a claimed record Completed from verified bKash data, then applies the booking action.
   * An amount / invoice mismatch is recorded for manual review and never applied (P4-T5).
   */
  private static async finalize(record: IBkashPayment, data: CompletionData, raw: object): Promise<ProcessResult> {
    // the query API may omit the invoice; the paymentId already binds the result to this record
    const matches =
      toCents(data.amount) === toCents(record.amount) && (data.invoiceNumber === undefined || data.invoiceNumber === record.invoiceNumber);
    const completed = await BkashPayment.findOneAndUpdate(
      { _id: record._id, status: "Processing" },
      {
        $set: {
          status: COMPLETED,
          trxId: data.trxId,
          ...(data.payerAccount ? { payerAccount: data.payerAccount } : {}),
          ...(matches ? {} : { needsManualReview: true, reviewReason: "AMOUNT_MISMATCH" }),
        },
        $unset: { lockedUntil: 1 },
        ...pushLog({
          step: "finalize",
          at: new Date(),
          ...(matches ? {} : { error: `mismatch: bKash amount ${data.amount ?? "-"} invoice ${data.invoiceNumber ?? "-"}` }),
        }),
      },
      { new: true, runValidators: true }
    );
    // P5-T11: bKash says paid but the record was already closed (e.g. a stalled processor): money is real,
    // so record it as Completed and send it to manual review instead of losing it
    const target =
      completed ??
      (await BkashPayment.findOneAndUpdate(
        { _id: record._id, status: { $in: ["Failed", "Cancelled", "Expired"] } },
        {
          $set: {
            status: COMPLETED,
            trxId: data.trxId,
            ...(data.payerAccount ? { payerAccount: data.payerAccount } : {}),
            needsManualReview: true,
            reviewReason: "PAID_AFTER_CLOSE",
          },
          $unset: { lockedUntil: 1 },
          ...pushLog({ step: "finalize", at: new Date(), error: "PAID_AFTER_CLOSE" }),
        },
        { new: true, runValidators: true }
      ));
    if (!target) return this.resultOf(record._id);
    if (!completed) logger.error({ invoiceNumber: record.invoiceNumber, trxId: data.trxId }, "[bkash] paid after the record was closed");

    // bKash took the money, so Payment is Completed whatever it says now (P4-T15: the existing
    // /web/pymnt/failed|cancel routes can change any Initiated Payment by transactionId)
    const previous = await Payment.findOneAndUpdate(
      { _id: record.payment, paymentStatus: { $ne: COMPLETED } },
      { $set: { paymentStatus: COMPLETED, paymentLog: raw } }
    );
    if (previous && previous.paymentStatus !== "Initiated") {
      logger.warn({ invoiceNumber: record.invoiceNumber, previousStatus: previous.paymentStatus }, "[bkash] Payment status corrected to Completed");
    }
    logger.info({ invoiceNumber: record.invoiceNumber, trxId: data.trxId, matches }, "[bkash] payment completed");
    // a record in review is skipped by applyBookingAction itself
    if (matches) await this.applyBookingAction(target._id);
    return this.resultOf(record._id);
  }

  /**
   * Applies the paid booking change exactly once. Takes its own lease, so the callback and cron retries
   * never run it twice. Never throws: failures are recorded on the record for the cron to retry (P4-T7).
   *
   * @param {Types.ObjectId} recordId - a Completed BkashPayment
   * @return {Promise<boolean>} true when this call took the record and attempted the action
   */
  public static async applyBookingAction(recordId: Types.ObjectId): Promise<boolean> {
    const record = await BkashPayment.findOneAndUpdate(
      { _id: recordId, status: COMPLETED, bookingApplied: false, needsManualReview: false, lockedUntil: { $not: { $gt: new Date() } } },
      { $set: { lockedUntil: leaseUntil() } },
      { new: true }
    );
    if (!record) return false;

    try {
      const reviewReason = await this.runBookingAction(record);
      await BkashPayment.updateOne(
        { _id: record._id },
        {
          $set: reviewReason ? { needsManualReview: true, reviewReason } : { bookingApplied: true },
          $unset: { lockedUntil: 1, ...(reviewReason ? {} : { applyError: 1 }) },
          ...pushLog({ step: "apply", at: new Date(), ...(reviewReason ? { error: reviewReason } : {}) }),
        },
        { runValidators: true }
      );
      if (reviewReason) logger.warn({ invoiceNumber: record.invoiceNumber, reviewReason }, "[bkash] paid but needs manual review");
    } catch (error) {
      await BkashPayment.updateOne(
        { _id: record._id },
        {
          $inc: { applyAttempts: 1 },
          $set: { applyError: errorMessage(error) },
          $unset: { lockedUntil: 1 },
          ...pushLog({ step: "apply", at: new Date(), error: errorMessage(error) }),
        },
        { runValidators: true }
      );
      logger.error({ invoiceNumber: record.invoiceNumber, error: errorMessage(error) }, "[bkash] booking action failed");
    }
    return true;
  }

  /**
   * Re-checks the booking (P4-T6) and calls the same existing method the SSLCommerz IPN uses
   * (api/v2/services/OnlinePaymentService.completePaymentByIPNCallback).
   *
   * @return {Promise<BkashReviewReason | undefined>} undefined when applied, otherwise why it needs review
   */
  private static async runBookingAction(record: IBkashPayment): Promise<BkashReviewReason | undefined> {
    const booking = await Booking.findOne({ _id: record.booking, user: record.user });
    if (!booking || !this.isApplicable(record, booking)) {
      // P4-T7: an earlier attempt threw, possibly after saving the booking; a human must check
      if (record.applyAttempts > 0) return "APPLY_FAILED";
      return (await this.hasAppliedTwin(record)) ? "DUPLICATE" : "BOOKING_STATE_CHANGED";
    }

    switch (record.paymentType) {
      case "Advance Payment": {
        const payment = await Payment.findById(record.payment, { discountAmount: 1 });
        await BookingService.checkinByUser(booking.user, booking._id, payment?.discountAmount);
        break;
      }
      case "Extension Payment":
        await BookingService.completeExtendRequest(booking);
        break;
      case "Due Payment":
        await BookingService.completeExtendDuePaymentByUser(booking);
        break;
    }
    return undefined;
  }

  private static isApplicable(record: IBkashPayment, booking: IBooking): boolean {
    const amount = toCents(record.amount);
    switch (record.paymentType) {
      case "Advance Payment":
        return booking.bookingStatus === "Booked";
      case "Extension Payment": {
        // IPackage (existing model) does not declare _id, although each stored package has one
        const requested = booking.requestedExtendPackage?.package as { _id?: Types.ObjectId } | undefined;
        return (
          booking.bookingStatus === "Checkin" &&
          Boolean(record.extendPackage) &&
          String(requested?._id) === String(record.extendPackage) &&
          toCents(booking.requestedExtendPackage?.amount) === amount
        );
      }
      case "Due Payment":
        return booking.hasDue === true && toCents(booking.dueAmount) === amount;
    }
  }

  /** Another payment for the same booking and type, from the same 24 h payment window, was already applied. */
  private static async hasAppliedTwin(record: IBkashPayment): Promise<boolean> {
    const window = bkashConfig.reconcileMaxAgeMs;
    const twin = await BkashPayment.exists({
      _id: { $ne: record._id },
      booking: record.booking,
      paymentType: record.paymentType,
      bookingApplied: true,
      createdAt: { $gte: new Date(record.createdAt.getTime() - window), $lte: new Date(record.createdAt.getTime() + window) },
    });
    return twin !== null;
  }

  /** P4-T2: atomic claim of an unprocessed record, or of one whose lease has expired. */
  private static claim(filter: FilterQuery<IBkashPayment>): Promise<IBkashPayment | null> {
    // $and keeps the caller's filter intact (spreading it would let these keys overwrite its own)
    return BkashPayment.findOneAndUpdate(
      {
        $and: [
          filter,
          { bkashPaymentId: { $type: "string" } },
          { $or: [{ status: "Initiated" }, { status: "Processing", lockedUntil: { $not: { $gt: new Date() } } }] },
        ],
      },
      { $set: { status: "Processing", lockedUntil: leaseUntil() } },
      { new: true, runValidators: true }
    );
  }

  /**
   * Gives the record back for the next callback / cron run. The lease value acts as a fencing token:
   * a processor whose lease expired cannot release a newer holder's lease.
   */
  private static async release(record: IBkashPayment): Promise<void> {
    const held = { _id: record._id, status: "Processing", lockedUntil: record.lockedUntil };
    // P5-T3: nothing was executed, so it is still simply open (a cancel/failure redirect can close it)
    const reopened = await BkashPayment.updateOne(
      { ...held, executeSentAt: { $exists: false } },
      { $set: { status: "Initiated" }, $unset: { lockedUntil: 1 } }
    );
    if (reopened.modifiedCount === 0) await BkashPayment.updateOne(held, { $set: { lockedUntil: new Date() } });
  }

  private static async addLog(recordId: Types.ObjectId, entry: IBkashLog): Promise<void> {
    await BkashPayment.updateOne({ _id: recordId }, pushLog(entry), { runValidators: true });
  }

  /** Success only once the booking was actually updated; paid-but-not-applied shows the pending page. */
  private static pageFor(record: Pick<IBkashPayment, "status" | "bookingApplied">): CallbackResult {
    return record.status === COMPLETED && !record.bookingApplied ? "pending" : RESULT_OF[record.status];
  }

  private static async currentResult(paymentId: string): Promise<{ result: CallbackResult; transactionId?: string }> {
    const record = await BkashPayment.findOne({ bkashPaymentId: paymentId }, { status: 1, bookingApplied: 1, invoiceNumber: 1 });
    return record ? { result: this.pageFor(record), transactionId: record.invoiceNumber } : { result: "failed" };
  }

  private static async resultOf(recordId: Types.ObjectId): Promise<ProcessResult> {
    const record = await BkashPayment.findById(recordId, { status: 1, bookingApplied: 1 });
    const result = record ? this.pageFor(record) : "failed";
    return result === "cancel" ? "failed" : result;
  }

  /**
   * Closes a record that matches `filter` (status included) and mirrors the status to its Payment.
   *
   * @return {Promise<IBkashPayment | null>} the closed record, or null when nothing matched
   */
  private static async closeRecord(
    filter: FilterQuery<IBkashPayment>,
    status: ClosedStatus,
    log?: IBkashLog
  ): Promise<IBkashPayment | null> {
    const closed = await BkashPayment.findOneAndUpdate(
      filter,
      { $set: { status }, $unset: { lockedUntil: 1 }, ...(log ? pushLog(log) : {}) },
      { new: true, runValidators: true }
    );
    if (closed) await this.closePayment(closed.payment, status);
    return closed;
  }

  private static async closePayment(paymentId: Types.ObjectId, status: ClosedStatus): Promise<void> {
    await Payment.updateOne({ _id: paymentId, paymentStatus: "Initiated" }, { $set: { paymentStatus: PAYMENT_STATUS_OF[status] } });
  }
}

export default BkashPaymentService;
