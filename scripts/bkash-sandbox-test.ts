/**
 * Manual bKash SANDBOX check (Phase 1). Dev tool only - never copied into Yes Parking.
 * Runs inside .workspace via scripts\sandbox.ps1 and needs the Docker test MongoDB
 * (the access token is shared through MongoDB to respect bKash's 2-calls-per-hour token limit).
 *
 *   sandbox.ps1 token                 ensure a valid shared token, show remaining lifetime
 *   sandbox.ps1 create [amount]       create a payment, print the bKash URL to open
 *   sandbox.ps1 execute <paymentId>   execute an authorized payment
 *   sandbox.ps1 query <paymentId>     show current payment status
 *
 * Prints gateway outcomes only (already redacted); never credentials or tokens.
 */
import crypto from "crypto";
import mongoose from "mongoose";
import getMongoConfig from "../src/config/mongodb";
import bkashConfig from "../src/config/bkash";
import BkashGatewayService from "../src/api/v2/services/BkashGatewayService";

const USAGE = "usage: token | create [amount] | execute <paymentId> | query <paymentId>";
// one of the sandbox customer wallets; bKash pre-fills it on the payment page
const SANDBOX_WALLET = "01770618575";

const print = (label: string, value: unknown): void => {
  console.log(`\n=== ${label} ===\n${JSON.stringify(value, null, 2)}`);
};

const requireArgument = (value: string | undefined, name: string): string => {
  if (!value) throw new Error(`${name} is required. ${USAGE}`);
  return value;
};

const run = async (command: string | undefined, argument: string | undefined): Promise<void> => {
  switch (command) {
    case "token":
      print("token", await BkashGatewayService.checkToken());
      return;
    case "create": {
      const amount = argument ? Number(argument) : 10;
      const invoiceNumber = `SBX-${crypto.randomBytes(5).toString("hex")}`;
      const result = await BkashGatewayService.createPayment({ amount, invoiceNumber, payerReference: SANDBOX_WALLET });
      print(`create (invoice ${invoiceNumber})`, result);
      if (result.outcome === "ok") {
        console.log(`\nOpen in a browser and pay with the sandbox wallet:\n${result.data.bkashURL}`);
        console.log(`\nAfter paying, copy the full address-bar URL you are redirected to (it shows the callback status).`);
        console.log(`Then run: sandbox.ps1 query ${result.data.paymentId}`);
      }
      return;
    }
    case "execute":
      print("execute", await BkashGatewayService.executePayment(requireArgument(argument, "paymentId")));
      return;
    case "query":
      print("query", await BkashGatewayService.queryPayment(requireArgument(argument, "paymentId")));
      return;
    default:
      throw new Error(USAGE);
  }
};

const main = async (): Promise<void> => {
  // T3: this tool must never touch the live gateway
  if (bkashConfig.isLive) throw new Error("Refusing to run: BKASH_IS_LIVE is true. This tool is sandbox-only.");
  if (!bkashConfig.isConfigured) throw new Error(`bKash is not configured: ${bkashConfig.configErrors.join(", ")}`);
  const { uri } = getMongoConfig();
  if (!uri || uri === "undefined") throw new Error("MONGODB_URI is not set (start the Docker test DB, see README)");
  await mongoose.connect(uri);
  try {
    console.log(`mode: sandbox | base: ${bkashConfig.baseUrl} | callback: ${bkashConfig.callbackUrl}`);
    await run(process.argv[2], process.argv[3]);
  } finally {
    await mongoose.disconnect();
  }
};

main()
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    console.error(`\nERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
