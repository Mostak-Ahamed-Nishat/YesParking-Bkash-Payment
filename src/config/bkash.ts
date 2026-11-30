// common.ts loads dotenv, so process.env is populated once this import has run
import commonConfig from "./common";

/**
 * bKash Tokenized Checkout configuration.
 *
 * Base URLs are constants on purpose: they must never be overridable from env (SSRF / credential
 * exfiltration). When anything required is missing, `isConfigured` is false and the gateway refuses
 * every call; the rest of the server keeps running.
 */
interface IBkashConfig {
  isConfigured: boolean;
  /** names of missing/invalid settings, for logs (never values) */
  configErrors: string[];
  isLive: boolean;
  baseUrl: string;
  appKey: string;
  appSecret: string;
  username: string;
  password: string;
  callbackUrl: string;
  /** host suffix a bkashURL must have before a user is redirected to it */
  trustedHostSuffix: string;
  timeoutMs: number;
  maxResponseBytes: number;
  tokenRefreshBeforeMs: number;
  /** bKash allows at most 2 grant/refresh calls per hour (developer.bka.sh token management) */
  tokenCallsPerHour: number;
  claimLeaseMs: number;
  reuseUrlWindowMs: number;
  reconcileCron: string;
  reconcileMinAgeMs: number;
  reconcileMaxAgeMs: number;
  unresolvedMaxAgeMs: number;
  orphanMaxAgeMs: number;
  reconcileBatchSize: number;
  maxApplyAttempts: number;
}

// v2 API per developer.bka.sh. The live base URL is not published in the docs: it stays empty until
// confirmed with bKash, which keeps live mode "not configured" (fail closed, never guessed).
const BASE_URL = {
  sandbox: "https://tokenized.sandbox.bka.sh/v2/tokenized-checkout",
  live: "",
} as const;

const MINUTE = 60 * 1000;

const readString = (name: string): string => (process.env[name] ?? "").trim();

const readPositiveInt = (name: string, fallback: number): number => {
  const raw = readString(name);
  if (raw === "") return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : NaN;
};

const isLive = readString("BKASH_IS_LIVE") === "true";
const appUrl = commonConfig.appUrl.trim().replace(/\/+$/, "");
const timeoutMs = readPositiveInt("BKASH_TIMEOUT_MS", 30000);

const credentials = {
  appKey: readString("BKASH_APP_KEY"),
  appSecret: readString("BKASH_APP_SECRET"),
  username: readString("BKASH_USERNAME"),
  password: readString("BKASH_PASSWORD"),
};

const configErrors: string[] = [
  ...(credentials.appKey ? [] : ["BKASH_APP_KEY missing"]),
  ...(credentials.appSecret ? [] : ["BKASH_APP_SECRET missing"]),
  ...(credentials.username ? [] : ["BKASH_USERNAME missing"]),
  ...(credentials.password ? [] : ["BKASH_PASSWORD missing"]),
  ...(Number.isNaN(timeoutMs) ? ["BKASH_TIMEOUT_MS must be a positive integer"] : []),
  ...(isLive && !appUrl.startsWith("https://") ? ["APP_URL must be https:// in live mode"] : []),
  ...(isLive && !BASE_URL.live ? ["live base URL not yet confirmed with bKash"] : []),
];

const bkashConfig: Readonly<IBkashConfig> = Object.freeze({
  isConfigured: configErrors.length === 0,
  configErrors,
  isLive,
  baseUrl: isLive ? BASE_URL.live : BASE_URL.sandbox,
  ...credentials,
  callbackUrl: `${appUrl}/web/bkash/callback`,
  // v2 checkout page is served from sandbox.payment.bkash.com
  trustedHostSuffix: ".bkash.com",
  timeoutMs,
  maxResponseBytes: 1024 * 1024,
  // tokens live 60 min; bKash recommends refreshing between the 50th and 55th minute
  tokenRefreshBeforeMs: 7 * MINUTE,
  tokenCallsPerHour: 2,
  // P4-T12: outlives a normal token + execute + query run. Overlap after expiry is still safe:
  // execute is sent once per payment (executeSentAt) and stale writers are fenced by lockedUntil
  claimLeaseMs: 5 * MINUTE,
  reuseUrlWindowMs: 2 * MINUTE,
  reconcileCron: "*/5 * * * *",
  reconcileMinAgeMs: 3 * MINUTE,
  reconcileMaxAgeMs: 24 * 60 * MINUTE,
  // executed but still unclear after this long -> manual review, no more polling
  unresolvedMaxAgeMs: 3 * 24 * 60 * MINUTE,
  orphanMaxAgeMs: 10 * MINUTE,
  reconcileBatchSize: 50,
  maxApplyAttempts: 10,
});

export default bkashConfig;
