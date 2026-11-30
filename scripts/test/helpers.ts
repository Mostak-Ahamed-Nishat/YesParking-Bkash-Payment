/**
 * Shared helpers for module tests (node:test, no extra packages). Dev tool only - never copied into Yes Parking.
 */
import { test as nodeTest } from "node:test";
import mongoose from "mongoose";
import getMongoConfig from "../../src/config/mongodb";

// node:test sets its failure exit code only on 'beforeExit', which never fires while Yes Parking's
// background handles keep the process alive. Failures are therefore counted here and decide the exit code.
let failures = 0;

/**
 * Drop-in for node:test `test`: records failures and prints the error immediately, so neither the
 * exit code nor the details depend on node:test's final report (which a forced exit cuts off).
 */
export const test = (name: string, fn: () => Promise<void> | void): void => {
  nodeTest(name, async () => {
    try {
      await fn();
    } catch (error) {
      failures++;
      console.error(`\n[FAIL] ${name}\n${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
      throw error;
    }
  });
};

const TEST_DB = "yesparking_bkash_autotest";
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);

/**
 * Connects to a dedicated, freshly emptied local test database.
 * P2-T8: refuses any host other than localhost, so a test run can never wipe a real database.
 */
export const connectTestDb = async (): Promise<void> => {
  const { uri } = getMongoConfig();
  const url = new URL(uri);
  if (!LOCAL_HOSTS.has(url.hostname)) {
    throw new Error(`Refusing to run tests against non-local MongoDB host "${url.hostname}"`);
  }
  url.pathname = `/${TEST_DB}`;
  await mongoose.connect(url.toString());
  if (mongoose.connection.db.databaseName !== TEST_DB) {
    throw new Error(`Connected to unexpected database "${mongoose.connection.db.databaseName}"`);
  }
  await mongoose.connection.db.dropDatabase();
};

export const disconnectTestDb = async (): Promise<void> => {
  await mongoose.disconnect();
};

/**
 * Imported Yes Parking modules open background handles (pino transport, Redis queues) that keep Node alive.
 * Exit once node:test has printed its results; the exit code comes from our own failure count.
 */
export const exitWhenDone = (): void => {
  setTimeout(() => {
    console.log(failures === 0 ? "\n[result] all tests passed" : `\n[result] ${failures} test(s) FAILED`);
    process.exit(failures === 0 ? 0 : 1);
  }, 1500);
};

/** True when a promise rejected with a MongoDB duplicate-key error. */
export const isDuplicateKeyError = (error: unknown): boolean => (error as { code?: number }).code === 11000;
