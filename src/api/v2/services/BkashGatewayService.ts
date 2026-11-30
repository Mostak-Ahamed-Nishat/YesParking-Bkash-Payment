import axios, { AxiosResponse } from "axios";
import { z } from "zod";
import bkashConfig from "../../../config/bkash";
import { logger } from "../../../lib/logger";
import BkashTokenService, { TokenGrant } from "./BkashTokenService";
import {
  GatewayOutcome,
  CreatePaymentInput,
  INVOICE_PATTERN,
  PAYMENT_ID_PATTERN,
  PAYER_REFERENCE_PATTERN,
  SECRET_KEYS,
  JSON_HEADERS,
  ERROR_CODE_KEYS,
  ERROR_MESSAGE_KEYS,
  SUCCESS_CODE,
} from "../types/bkashTypes";
import {
  isRecord,
  tokenResponseSchema,
  createResponseSchema,
  executeResponseSchema,
  queryResponseSchema,
  TokenResponse,
  CreatePaymentData,
  ExecutePaymentData,
  QueryPaymentData,
} from "../schemas/bkashSchemas";

export type { GatewayOutcome, CreatePaymentInput };
export type { CreatePaymentData, ExecutePaymentData, QueryPaymentData } from "../schemas/bkashSchemas";

// T1/T2: strip secrets from anything that may be stored or logged
const redact = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(redact);
  if (!isRecord(value)) return value;
  return Object.keys(value).reduce<Record<string, unknown>>((clean, key) => {
    clean[key] = SECRET_KEYS.has(key.toLowerCase()) ? "[REDACTED]" : redact(value[key]);
    return clean;
  }, {});
};

const pickString = (data: Record<string, unknown>, keys: string[]): string | undefined => {
  for (const key of keys) {
    const value = data[key];
    if (typeof value === "string" && value !== "") return value;
  }
  return undefined;
};

// T1: never expose axios errors (they carry request headers/body with credentials)
const describeError = (error: unknown): string => {
  if (axios.isAxiosError(error)) return `${error.code ?? "HTTP_ERROR"}: ${error.message}`;
  return error instanceof Error ? error.message : "unexpected error";
};

// T13: amounts must be finite, positive, at most 2 decimals
const toBkashAmount = (amount: number): string => {
  const cents = Math.round(amount * 100);
  if (!Number.isFinite(amount) || amount <= 0 || Math.abs(amount * 100 - cents) > 1e-6) {
    throw new Error("Invalid bKash amount: must be a positive number with at most 2 decimals");
  }
  return (cents / 100).toFixed(2);
};

const assertPattern = (value: string, pattern: RegExp, field: string): void => {
  if (!pattern.test(value)) throw new Error(`Invalid bKash ${field}`);
};

// T4/T17: refuse to run half-configured; names of missing settings only, never values
const assertConfigured = (): void => {
  if (!bkashConfig.isConfigured) throw new Error(`bKash is not configured: ${bkashConfig.configErrors.join(", ")}`);
};

// R3: bKash v2 docs disagree on the Authorization header: the field table says "Bearer token", every
// curl sample sends the raw id_token. The raw form was accepted by the sandbox (2026-11-28), so it is
// tried first; the accepted form is remembered per process.
type AuthForm = "raw" | "bearer";
let preferredAuthForm: AuthForm = "raw";

const otherAuthForm = (form: AuthForm): AuthForm => (form === "raw" ? "bearer" : "raw");

const authHeaderValue = (idToken: string, form: AuthForm): string => {
  const token = idToken.replace(/^Bearer\s+/i, "");
  return form === "bearer" ? `Bearer ${token}` : token;
};

const isAuthRejected = (status: number): boolean => status === 401 || status === 403;

/**
 * HTTP client for bKash Tokenized Checkout v2 (without agreement). Knows nothing about bookings.
 * Public methods throw only for programming/config errors (not configured, invalid input);
 * every bKash-side problem is returned as a GatewayOutcome.
 */
class BkashGatewayService {
  /**
   * Makes sure a valid shared token exists (fetching one only if needed, within the hourly limit).
   *
   * @return {Promise<GatewayOutcome<{ expiresInSeconds: number }>>} remaining token lifetime; the token itself is never returned
   */
  public static async checkToken(): Promise<GatewayOutcome<{ expiresInSeconds: number }>> {
    assertConfigured();
    try {
      await this.getToken();
    } catch (error) {
      return { outcome: "unknown", error: `token unavailable: ${describeError(error)}` };
    }
    return { outcome: "ok", data: { expiresInSeconds: BkashTokenService.secondsRemaining() }, raw: {} };
  }

  /**
   * Creates a checkout payment without agreement.
   *
   * @param {CreatePaymentInput} input - server-computed amount, unique invoice number, payer reference
   * @return {Promise<GatewayOutcome<CreatePaymentData>>} paymentId and the bKash page URL to send the user to
   */
  public static async createPayment(input: CreatePaymentInput): Promise<GatewayOutcome<CreatePaymentData>> {
    assertConfigured();
    assertPattern(input.invoiceNumber, INVOICE_PATTERN, "invoiceNumber");
    assertPattern(input.payerReference, PAYER_REFERENCE_PATTERN, "payerReference");
    const body = {
      payerReference: input.payerReference,
      callbackURL: bkashConfig.callbackUrl,
      amount: toBkashAmount(input.amount),
      currency: "BDT",
      intent: "sale",
      merchantInvoiceNumber: input.invoiceNumber,
    };
    return this.authorizedPost("create", "/payment/create", body, createResponseSchema);
  }

  /**
   * Executes an authorized payment. Never retried automatically (T10):
   * an "unknown" result must be resolved with queryPayment. A paymentId can be executed only once.
   *
   * @param {string} paymentId - bKash paymentId
   * @return {Promise<GatewayOutcome<ExecutePaymentData>>} transaction details on success
   */
  public static async executePayment(paymentId: string): Promise<GatewayOutcome<ExecutePaymentData>> {
    assertConfigured();
    assertPattern(paymentId, PAYMENT_ID_PATTERN, "paymentId");
    return this.authorizedPost("execute", "/payment/execute", { paymentId }, executeResponseSchema);
  }

  /**
   * Reads the current state of a payment. Safe to call any number of times.
   *
   * @param {string} paymentId - bKash paymentId
   * @return {Promise<GatewayOutcome<QueryPaymentData>>} current transaction status
   */
  public static async queryPayment(paymentId: string): Promise<GatewayOutcome<QueryPaymentData>> {
    assertConfigured();
    assertPattern(paymentId, PAYMENT_ID_PATTERN, "paymentId");
    return this.authorizedPost("query", "/query/payment", { paymentId }, queryResponseSchema);
  }

  private static getToken(): Promise<string> {
    return BkashTokenService.getToken((refreshToken) => this.fetchToken(refreshToken));
  }

  /** Exactly one bKash call: refresh when a refresh token exists, otherwise grant (T15 counts each call). */
  private static async fetchToken(refreshToken: string | undefined): Promise<TokenGrant> {
    const credentials = { app_key: bkashConfig.appKey, app_secret: bkashConfig.appSecret };
    const result = refreshToken
      ? await this.requestToken("token.refresh", "/auth/refresh-token", { ...credentials, refresh_token: refreshToken })
      : await this.requestToken("token.grant", "/auth/grant-token", credentials);
    if (result.outcome === "ok") {
      return { idToken: result.data.id_token, refreshToken: result.data.refresh_token, expiresInSeconds: result.data.expires_in };
    }
    throw new Error(result.outcome === "failed" ? `token rejected (${result.code})` : `token request failed (${result.error})`);
  }

  /**
   * Authorized call with bounded retries, only on 401/403 (rejected by the authorizer before processing,
   * so no payment was touched - T10): first the other Authorization form with the same token (R3, costs
   * no token call), then once with a new token, again trying both forms. At most 4 requests, 1 token call.
   */
  private static async authorizedPost<S extends z.ZodTypeAny>(
    operation: string,
    path: string,
    body: object,
    schema: S
  ): Promise<GatewayOutcome<z.infer<S>>> {
    for (let tokenAttempt = 1; ; tokenAttempt++) {
      let idToken: string;
      try {
        idToken = await this.getToken();
      } catch (error) {
        // T12: without a token nothing was sent; report unknown so no payment is marked failed
        return this.logOutcome(operation, undefined, { outcome: "unknown", error: `token unavailable: ${describeError(error)}` });
      }
      const forms: AuthForm[] = [preferredAuthForm, otherAuthForm(preferredAuthForm)];
      let response: AxiosResponse<unknown> | undefined;
      for (const form of forms) {
        const headers = { ...JSON_HEADERS, Authorization: authHeaderValue(idToken, form), "X-App-Key": bkashConfig.appKey };
        const sent = await this.send(operation, path, body, headers);
        if (!("status" in sent)) return sent;
        response = sent;
        if (!isAuthRejected(sent.status)) {
          if (form !== preferredAuthForm) {
            preferredAuthForm = form;
            logger.warn({ operation, authForm: form }, "[bkash] Authorization header form switched");
          }
          return this.logOutcome(operation, sent.status, this.classify(sent, schema));
        }
        logger.warn({ operation, authForm: form, httpStatus: sent.status }, "[bkash] authorization rejected");
      }
      if (tokenAttempt === 1) {
        await BkashTokenService.invalidate(idToken);
        logger.warn({ operation }, "[bkash] token rejected in both header forms, retrying once with a new token");
        continue;
      }
      // both forms rejected with a fresh token too: report what bKash said, never retry further
      return this.logOutcome(operation, response?.status, response ? this.classify(response, schema) : { outcome: "unknown", error: "no response" });
    }
  }

  private static async requestToken(operation: string, path: string, body: object): Promise<GatewayOutcome<TokenResponse>> {
    const headers = { ...JSON_HEADERS, username: bkashConfig.username, password: bkashConfig.password };
    const response = await this.send(operation, path, body, headers);
    if (!("status" in response)) return response;
    return this.logOutcome(operation, response.status, this.classify(response, tokenResponseSchema));
  }

  /** Single network call. Returns the raw response, or an "unknown" outcome when no response arrived. */
  private static async send(
    operation: string,
    path: string,
    body: object,
    headers: Record<string, string>
  ): Promise<AxiosResponse<unknown> | GatewayOutcome<never>> {
    try {
      return await axios.post<unknown>(bkashConfig.baseUrl + path, body, {
        headers,
        timeout: bkashConfig.timeoutMs, // T9
        maxRedirects: 0, // T6: credentials are never re-sent to another host
        maxContentLength: bkashConfig.maxResponseBytes,
        maxBodyLength: bkashConfig.maxResponseBytes,
        validateStatus: () => true, // every HTTP status is classified below
      });
    } catch (error) {
      return this.logOutcome(operation, undefined, { outcome: "unknown", error: describeError(error) });
    }
  }

  private static classify<S extends z.ZodTypeAny>(response: AxiosResponse<unknown>, schema: S): GatewayOutcome<z.infer<S>> {
    const { status, data } = response;
    if (!isRecord(data)) return { outcome: "unknown", error: `HTTP ${status}: non-JSON response` };
    const raw = redact(data) as object;
    const code = pickString(data, ERROR_CODE_KEYS);
    const isErrorBody = code !== undefined && code !== SUCCESS_CODE;
    if (status >= 200 && status < 300 && !isErrorBody) {
      const parsed = schema.safeParse(data);
      if (parsed.success) return { outcome: "ok", data: parsed.data, raw };
    }
    if (isErrorBody && status < 500) {
      return { outcome: "failed", code, message: pickString(data, ERROR_MESSAGE_KEYS) ?? "", raw };
    }
    return { outcome: "unknown", error: `HTTP ${status}: unexpected response`, raw };
  }

  // T14: operation, status and codes only - never payloads or personal data
  private static logOutcome<T extends GatewayOutcome<unknown>>(operation: string, httpStatus: number | undefined, result: T): T {
    const details = {
      operation,
      httpStatus,
      outcome: result.outcome,
      ...(result.outcome === "failed" ? { code: result.code, message: result.message } : {}),
      ...(result.outcome === "unknown" ? { error: result.error } : {}),
    };
    if (result.outcome === "ok") logger.info(details, "[bkash] gateway call");
    else logger.warn(details, "[bkash] gateway call");
    return result;
  }
}

export default BkashGatewayService;
