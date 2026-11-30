/**
 * Test data builders and gateway stubs shared by phase tests. Dev tool only.
 */
import crypto from "crypto";
import { Types } from "mongoose";
import { User, IUser } from "../../src/models/User";
import { ParkingSpace, IParkingSpace } from "../../src/models/ParkingSpace";
import { Booking, IBooking } from "../../src/models/Booking";
import { PromoCode } from "../../src/models/PromoCode";
import BkashGatewayService, {
  CreatePaymentInput,
  GatewayOutcome,
  CreatePaymentData,
  ExecutePaymentData,
  QueryPaymentData,
} from "../../src/api/v2/services/BkashGatewayService";

const DAY_MS = 24 * 60 * 60 * 1000;

export const minutePackage = { name: "1 hour", parkingCategory: "Car", durationType: "Minute", duration: 60, price: 100 };

export const createUser = (overrides: Record<string, unknown> = {}): Promise<IUser> =>
  User.create({
    name: "Test User",
    mobileNumber: `01${crypto.randomInt(100000000, 999999999)}`,
    userStatus: "Active",
    ...overrides,
  });

export interface SpaceFixture {
  space: IParkingSpace;
  slotId: Types.ObjectId;
  carMinutePackageId: string;
  carDayPackageId: string;
  bikeMinutePackageId: string;
}

export const createParkingSpace = async (): Promise<SpaceFixture> => {
  const slotId = new Types.ObjectId();
  const space = await ParkingSpace.create({
    landlord: new Types.ObjectId(),
    landlordDisplayName: "Test Landlord",
    parkingNo: `P-${crypto.randomInt(1000, 9999)}`,
    address: "Dhaka",
    coordinates: [90.4, 23.8],
    dailySlots: [{ day: "Monday", slots: [{ _id: slotId, parkingCategory: "Car", startTime: 0, endTime: 1439 }] }],
    packages: [
      minutePackage,
      { name: "1 day", parkingCategory: "Car", durationType: "Day", duration: 1, price: 500 },
      { name: "Bike hour", parkingCategory: "Bike", durationType: "Minute", duration: 60, price: 30 },
    ],
  });
  // IPackage (existing model) does not declare _id, although Mongoose adds one to each package
  const [carMinute, carDay, bikeMinute] = (space.packages as unknown as { _id: unknown }[]).map((item) => String(item._id));
  return { space, slotId, carMinutePackageId: carMinute, carDayPackageId: carDay, bikeMinutePackageId: bikeMinute };
};

export const createBooking = (user: IUser, fixture: SpaceFixture, overrides: Record<string, unknown> = {}): Promise<IBooking> =>
  Booking.create({
    user: user._id,
    parkingSpace: fixture.space._id,
    vehicle: new Types.ObjectId(),
    vehicleType: "Car",
    slot: { _id: fixture.slotId, startTime: 0, endTime: 1439 },
    package: minutePackage,
    bookingStatus: "Booked",
    bookedAt: new Date(),
    createdBy: user._id,
    ...overrides,
  });

export const createPromoCode = (code: string, discount: number) =>
  PromoCode.create({
    code,
    discount,
    status: "Active",
    startDate: new Date(Date.now() - DAY_MS),
    endDate: new Date(Date.now() + DAY_MS),
  });

type GatewayFn<A, R> = (input: A) => Promise<GatewayOutcome<R>>;
type CreateImpl = GatewayFn<CreatePaymentInput, CreatePaymentData>;
export type ExecuteImpl = GatewayFn<string, ExecutePaymentData>;
export type QueryImpl = GatewayFn<string, QueryPaymentData>;

export const okCreate: CreateImpl = async (input) => ({
  outcome: "ok",
  data: { paymentId: `TR${input.invoiceNumber}`, bkashURL: `https://sandbox.payment.bkash.com/?paymentId=TR${input.invoiceNumber}` },
  raw: { paymentId: `TR${input.invoiceNumber}` },
});

/** bKash paymentId of a record created through okCreate. */
export const invoiceOf = (paymentId: string): string => paymentId.replace(/^TR/, "");

/** execute that completes with the given amount (invoice derived from the paymentId, like bKash echoes it). */
export const okExecute = (amount: string): ExecuteImpl => async (paymentId) => ({
  outcome: "ok",
  data: { paymentId, trxId: `TRX${invoiceOf(paymentId)}`, transactionStatus: "Completed", amount, merchantInvoiceNumber: invoiceOf(paymentId) },
  raw: { paymentId, transactionStatus: "Completed" },
});

export const failedOutcome = (code: string) => ({ outcome: "failed" as const, code, message: `bKash error ${code}`, raw: { externalCode: code } });
export const unknownOutcome = { outcome: "unknown" as const, error: "ECONNABORTED: timeout" };

export const queryStatus = (transactionStatus: string, amount = "100.00"): QueryImpl => async (paymentId) => ({
  outcome: "ok",
  data: {
    paymentId,
    transactionStatus,
    amount,
    merchantInvoice: invoiceOf(paymentId),
    ...(transactionStatus === "Completed" ? { trxId: `TRX${invoiceOf(paymentId)}` } : {}),
  },
  raw: { paymentId, transactionStatus },
});

/** Replaces one gateway method for one test; returns recorded calls and a restore function. */
const stub = <A, R>(read: () => GatewayFn<A, R>, write: (fn: GatewayFn<A, R>) => void, impl: GatewayFn<A, R>) => {
  const original = read();
  const calls: A[] = [];
  write(async (input) => {
    calls.push(input);
    return impl(input);
  });
  return { calls, restore: () => write(original) };
};

export const stubCreatePayment = (impl: CreateImpl) =>
  stub(() => BkashGatewayService.createPayment, (fn) => (BkashGatewayService.createPayment = fn), impl);

export const stubExecutePayment = (impl: ExecuteImpl) =>
  stub(() => BkashGatewayService.executePayment, (fn) => (BkashGatewayService.executePayment = fn), impl);

/** Replaces BkashGatewayService.checkToken so tests never ask bKash for a token (2 calls per hour limit). */
export const stubCheckToken = (available = true) => {
  const original = BkashGatewayService.checkToken;
  BkashGatewayService.checkToken = async () =>
    available ? { outcome: "ok", data: { expiresInSeconds: 3600 }, raw: {} } : { outcome: "unknown", error: "token unavailable" };
  return { restore: () => (BkashGatewayService.checkToken = original) };
};

export const stubQueryPayment = (impl: QueryImpl) =>
  stub(() => BkashGatewayService.queryPayment, (fn) => (BkashGatewayService.queryPayment = fn), impl);
