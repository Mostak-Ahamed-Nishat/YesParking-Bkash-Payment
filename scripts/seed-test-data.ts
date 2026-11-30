/**
 * Creates fresh test data in the LOCAL dev database for manual API testing and writes a Postman
 * environment with a ready token and ids. Dev tool only - never copied into Yes Parking.
 */
import fs from "fs";
import path from "path";
import mongoose from "mongoose";
import getMongoConfig from "../src/config/mongodb";
import { generateAccessToken } from "../src/utils/JwtUtils";
import { createBooking, createParkingSpace, createUser } from "./test/fixtures";

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);
const HOUR = 60 * 60 * 1000;

const main = async (): Promise<void> => {
  const { uri, options } = getMongoConfig();
  // never seed anything but the local Docker database
  if (!LOCAL_HOSTS.has(new URL(uri).hostname)) throw new Error(`Refusing to seed non-local MongoDB host "${new URL(uri).hostname}"`);
  await mongoose.connect(uri, options());

  const user = await createUser({ name: "bKash Test User" });
  const fixture = await createParkingSpace();
  const advance = await createBooking(user, fixture);
  const extend = await createBooking(user, fixture, {
    bookingStatus: "Checkin",
    checkinAt: new Date(),
    expectedCheckoutTime: new Date(Date.now() + HOUR),
    parkingCharges: { advanceParkingCharge: { amount: 100 }, extendedParkingCharge: [] },
  });
  const due = await createBooking(user, fixture, { bookingStatus: "Completed", hasDue: true, dueAmount: 75 });
  const token = generateAccessToken({ userId: String(user._id), userType: "User" });

  const values: Record<string, string> = {
    baseUrl: `http://localhost:${process.env.PORT || 3000}`,
    token,
    advanceBookingId: String(advance._id),
    extendBookingId: String(extend._id),
    extendPackageId: fixture.carMinutePackageId,
    dueBookingId: String(due._id),
  };
  const environment = {
    name: "bKash local",
    values: Object.entries(values).map(([key, value]) => ({ key, value, enabled: true })),
  };
  const target = path.resolve(__dirname, "..", "..", "postman", "bkash-local.postman_environment.json");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(environment, null, 2));

  console.log("\nTest data created:");
  console.log(`  user mobile         : ${user.mobileNumber}`);
  console.log(`  advanceBookingId    : ${values.advanceBookingId}   (Booked, 100 Tk)`);
  console.log(`  extendBookingId     : ${values.extendBookingId}   (Checkin) + extendPackageId ${values.extendPackageId} (100 Tk)`);
  console.log(`  dueBookingId        : ${values.dueBookingId}   (due 75 Tk)`);
  console.log(`\nPostman environment written: ${target}`);
  console.log("Note: Yes Parking auto-cancels Booked bookings after 1 hour - run seed again if needed.\n");
  await mongoose.disconnect();
  process.exit(0);
};

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
