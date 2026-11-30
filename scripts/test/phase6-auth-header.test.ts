/**
 * Phase 6 - Authorization header form fallback (R3). bKash HTTP and the token service are stubbed:
 * no real bKash call and no token call is made. Tests run in order: the accepted form is remembered per process.
 */
import { after } from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import BkashGatewayService from "../../src/api/v2/services/BkashGatewayService";
import BkashTokenService from "../../src/api/v2/services/BkashTokenService";
import { exitWhenDone, test } from "./helpers";

interface SentRequest {
  url: string;
  authorization: string;
}

// one scripted HTTP status per request; 200 with an empty body classifies as "unknown", which is enough here
const stubHttp = (statuses: number[]) => {
  const original = axios.post;
  const sent: SentRequest[] = [];
  (axios as { post: unknown }).post = async (url: string, _body: unknown, config: { headers: Record<string, string> }) => {
    sent.push({ url, authorization: config.headers.Authorization });
    const status = statuses[sent.length - 1];
    if (status === undefined) throw new Error(`unexpected request #${sent.length}`);
    const data = status === 200 ? {} : { statusCode: "9999", statusMessage: "rejected" };
    return { status, data, headers: {}, config, statusText: "" };
  };
  return { sent, restore: () => ((axios as { post: unknown }).post = original) };
};

const stubTokens = (tokens: string[]) => {
  const originalGet = BkashTokenService.getToken;
  const originalInvalidate = BkashTokenService.invalidate;
  const invalidated: string[] = [];
  let next = 0;
  BkashTokenService.getToken = async () => tokens[Math.min(next, tokens.length - 1)];
  BkashTokenService.invalidate = async (token: string) => {
    invalidated.push(token);
    next++;
  };
  return {
    invalidated,
    restore: () => {
      BkashTokenService.getToken = originalGet;
      BkashTokenService.invalidate = originalInvalidate;
    },
  };
};

const run = async (
  statuses: number[],
  tokens: string[],
  call: () => Promise<unknown>
): Promise<{ sent: SentRequest[]; invalidated: string[]; result: unknown }> => {
  const http = stubHttp(statuses);
  const token = stubTokens(tokens);
  try {
    const result = await call();
    return { sent: http.sent, invalidated: token.invalidated, result };
  } finally {
    http.restore();
    token.restore();
  }
};

const query = () => BkashGatewayService.queryPayment("TESTPAYMENTID");
const execute = () => BkashGatewayService.executePayment("TESTPAYMENTID");

test("R3-1 raw id_token is sent first (form accepted by the sandbox)", async () => {
  const { sent, invalidated } = await run([200], ["tok1"], query);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].authorization, "tok1");
  assert.deepEqual(invalidated, []);
});

test("R3-2 raw rejected -> Bearer with the SAME token, no token call; Bearer is then remembered", async () => {
  const first = await run([401, 200], ["tok1"], query);
  assert.deepEqual(first.sent.map((r) => r.authorization), ["tok1", "Bearer tok1"]);
  assert.deepEqual(first.invalidated, [], "header form problem must not burn a token call");

  const second = await run([200], ["tok1"], query);
  assert.deepEqual(second.sent.map((r) => r.authorization), ["Bearer tok1"]);
});

test("R3-3 both forms rejected -> one new token, both forms again; stops after 4 requests", async () => {
  const { sent, invalidated, result } = await run([401, 403, 401, 401], ["tok1", "tok2"], query);
  assert.deepEqual(sent.map((r) => r.authorization), ["Bearer tok1", "tok1", "Bearer tok2", "tok2"]);
  assert.deepEqual(invalidated, ["tok1"], "exactly one token invalidation (hourly limit)");
  assert.notEqual((result as { outcome: string }).outcome, "ok");
});

test("R3-4 fresh token accepted in the other form -> that form is remembered", async () => {
  const first = await run([401, 401, 401, 200], ["tok1", "tok2"], query);
  assert.deepEqual(first.sent.map((r) => r.authorization), ["Bearer tok1", "tok1", "Bearer tok2", "tok2"]);
  const second = await run([200], ["tok2"], query);
  assert.deepEqual(second.sent.map((r) => r.authorization), ["tok2"]);
});

test("R3-5 execute is NOT retried on a non-auth failure (5xx / timeout territory)", async () => {
  const { sent, result } = await run([500], ["tok1"], execute);
  assert.equal(sent.length, 1);
  assert.equal((result as { outcome: string }).outcome, "unknown");
});

test("R3-6 execute is NOT retried on a bKash business error (HTTP 400)", async () => {
  const { sent, result } = await run([400], ["tok1"], execute);
  assert.equal(sent.length, 1);
  assert.equal((result as { outcome: string }).outcome, "failed");
});

test("R3-7 a token that already carries 'Bearer ' is normalised, never double-prefixed", async () => {
  const { sent } = await run([401, 200], ["Bearer tok9"], query);
  assert.deepEqual(sent.map((r) => r.authorization), ["tok9", "Bearer tok9"]);
});

test("R3-8 network error (no HTTP response) is returned as unknown without trying the other form", async () => {
  const original = axios.post;
  let calls = 0;
  (axios as { post: unknown }).post = async () => {
    calls++;
    throw new Error("socket hang up");
  };
  const token = stubTokens(["tok1"]);
  try {
    const result = await execute();
    assert.equal(calls, 1);
    assert.equal(result.outcome, "unknown");
  } finally {
    (axios as { post: unknown }).post = original;
    token.restore();
  }
});

after(exitWhenDone);
