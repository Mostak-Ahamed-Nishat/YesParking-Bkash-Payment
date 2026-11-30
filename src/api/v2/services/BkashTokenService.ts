import crypto from "crypto";
import bkashConfig from "../../../config/bkash";
import { BkashToken, IBkashToken } from "../../../models/BkashToken";
import { logger } from "../../../lib/logger";

export interface TokenGrant {
  idToken: string;
  refreshToken: string;
  expiresInSeconds: number;
}

/** Performs exactly ONE bKash call: refresh when a refresh token is given, otherwise grant. */
export type TokenFetcher = (refreshToken: string | undefined) => Promise<TokenGrant>;

interface UsableToken {
  idToken: string;
  expiresAt: number;
}

const TOKEN_DOC_ID = "default";
const ONE_HOUR_MS = 60 * 60 * 1000;
// docs: refresh_token expires after 30 days; keep a 1-day margin
const REFRESH_TOKEN_LIFETIME_MS = 29 * 24 * ONE_HOUR_MS;
const POLL_INTERVAL_MS = 500;
const DUPLICATE_KEY = 11000;
const processId = crypto.randomBytes(8).toString("hex");

// T16: key derived from app_secret (never stored) so a DB dump alone does not reveal tokens
const encryptionKey = (): Buffer =>
  crypto.createHash("sha256").update(`yes-parking:bkash-token:${bkashConfig.appSecret}`).digest();

const encrypt = (plain: string): string => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString("base64")).join(".");
};

const decrypt = (payload: string): string => {
  const [iv, tag, encrypted] = payload.split(".").map((part) => Buffer.from(part, "base64"));
  const decipher = crypto.createDecipheriv("aes-256-gcm", encryptionKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
};

const hash = (value: string): string => crypto.createHash("sha256").update(value).digest("hex");

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const isUsable = (expiresAt: Date | number | undefined): boolean =>
  expiresAt !== undefined && new Date(expiresAt).getTime() - bkashConfig.tokenRefreshBeforeMs > Date.now();

const lockLeaseMs = (): number => bkashConfig.timeoutMs + 15000;

/**
 * Provides one bKash access token shared by every API process (T15).
 * Order: in-process cache -> shared DB copy -> (one process, under a DB lock, within the hourly limit) bKash.
 */
class BkashTokenService {
  private static cache: UsableToken | undefined;
  private static pending: Promise<string> | undefined;

  /**
   * Returns a valid access token, fetching one from bKash only when no process has a usable one.
   *
   * @param {TokenFetcher} fetcher - performs a single grant/refresh call
   * @return {Promise<string>} id_token
   * @throws {Error} when no token can be obtained (limit reached, bKash rejected, lock wait timed out)
   */
  public static async getToken(fetcher: TokenFetcher): Promise<string> {
    const cached = this.cache;
    if (cached && isUsable(cached.expiresAt)) return cached.idToken;
    // single-flight within this process
    if (!this.pending) {
      this.pending = (async () => {
        try {
          return await this.loadOrFetch(fetcher);
        } finally {
          this.pending = undefined;
        }
      })();
    }
    return this.pending;
  }

  /**
   * Discards a token bKash rejected. The shared copy is expired only if it is that same token,
   * so a process holding a stale token cannot invalidate a fresh one obtained by another process.
   *
   * @param {string} rejectedToken - the id_token that received 401/403
   */
  public static async invalidate(rejectedToken: string): Promise<void> {
    this.cache = undefined;
    await BkashToken.updateOne(
      { _id: TOKEN_DOC_ID, idTokenHash: hash(rejectedToken) },
      { $set: { expiresAt: new Date(0) } }
    );
  }

  /**
   * @return {number} seconds until the cached token expires (0 when none)
   */
  public static secondsRemaining(): number {
    const cached = this.cache;
    return cached ? Math.max(0, Math.floor((cached.expiresAt - Date.now()) / 1000)) : 0;
  }

  private static async loadOrFetch(fetcher: TokenFetcher): Promise<string> {
    const deadline = Date.now() + lockLeaseMs();
    for (;;) {
      const stored = this.decodeStored(await BkashToken.findById(TOKEN_DOC_ID).lean());
      if (stored) return this.remember(stored);
      if (await this.acquireLock()) {
        try {
          return await this.fetchAndStore(fetcher);
        } finally {
          await this.releaseLock();
        }
      }
      if (Date.now() > deadline) throw new Error("timed out waiting for another process to obtain a bKash token");
      await sleep(POLL_INTERVAL_MS);
    }
  }

  private static async fetchAndStore(fetcher: TokenFetcher): Promise<string> {
    const doc = await BkashToken.findById(TOKEN_DOC_ID).lean();
    // another process may have stored a token between our read and our lock
    const stored = this.decodeStored(doc);
    if (stored) return this.remember(stored);

    const now = Date.now();
    const recentCalls = (doc?.recentCalls ?? []).filter((at) => new Date(at).getTime() > now - ONE_HOUR_MS);
    if (recentCalls.length >= bkashConfig.tokenCallsPerHour) {
      const nextAllowed = new Date(Math.min(...recentCalls.map((at) => new Date(at).getTime())) + ONE_HOUR_MS);
      throw new Error(`bKash token call limit (${bkashConfig.tokenCallsPerHour}/hour) reached; next allowed at ${nextAllowed.toISOString()}`);
    }

    const refreshToken = this.decodeRefreshToken(doc);
    // the attempt counts against the limit even if it fails, so record it first
    await BkashToken.updateOne(
      { _id: TOKEN_DOC_ID, lockOwner: processId },
      { $set: { recentCalls: [...recentCalls, new Date(now)] } }
    );

    let grant: TokenGrant;
    try {
      grant = await fetcher(refreshToken);
    } catch (error) {
      // a failed refresh token must not be retried; the next attempt grants instead
      if (refreshToken) {
        await BkashToken.updateOne({ _id: TOKEN_DOC_ID, lockOwner: processId }, { $unset: { refreshTokenEncrypted: 1 } });
      }
      throw error;
    }

    const expiresAt = Date.now() + grant.expiresInSeconds * 1000;
    await BkashToken.updateOne(
      { _id: TOKEN_DOC_ID, lockOwner: processId },
      {
        $set: {
          idTokenEncrypted: encrypt(grant.idToken),
          idTokenHash: hash(grant.idToken),
          refreshTokenEncrypted: encrypt(grant.refreshToken),
          expiresAt: new Date(expiresAt),
          // a refresh keeps the original refresh-token expiry; only a grant starts a new 30-day window
          ...(refreshToken ? {} : { refreshTokenExpiresAt: new Date(now + REFRESH_TOKEN_LIFETIME_MS) }),
        },
      }
    );
    logger.info({ via: refreshToken ? "refresh" : "grant", expiresInSeconds: grant.expiresInSeconds }, "[bkash] token stored");
    return this.remember({ idToken: grant.idToken, expiresAt });
  }

  private static async acquireLock(): Promise<boolean> {
    const now = new Date();
    try {
      const doc = await BkashToken.findOneAndUpdate(
        { _id: TOKEN_DOC_ID, $or: [{ lockedUntil: { $exists: false } }, { lockedUntil: null }, { lockedUntil: { $lt: now } }] },
        { $set: { lockOwner: processId, lockedUntil: new Date(now.getTime() + lockLeaseMs()) } },
        { upsert: true, new: true }
      ).lean();
      return doc?.lockOwner === processId;
    } catch (error: unknown) {
      // upsert raced with another process holding the lock
      if ((error as { code?: number }).code === DUPLICATE_KEY) return false;
      throw error;
    }
  }

  private static async releaseLock(): Promise<void> {
    await BkashToken.updateOne({ _id: TOKEN_DOC_ID, lockOwner: processId }, { $unset: { lockOwner: 1, lockedUntil: 1 } });
  }

  private static decodeStored(doc: Partial<IBkashToken> | null): UsableToken | undefined {
    if (!doc?.idTokenEncrypted || !isUsable(doc.expiresAt)) return undefined;
    try {
      return { idToken: decrypt(doc.idTokenEncrypted), expiresAt: new Date(doc.expiresAt as Date).getTime() };
    } catch {
      // app_secret changed or data corrupted: treat as no token
      logger.warn("[bkash] stored token could not be decrypted; a new one will be requested");
      return undefined;
    }
  }

  private static decodeRefreshToken(doc: Partial<IBkashToken> | null): string | undefined {
    if (!doc?.refreshTokenEncrypted || !doc.refreshTokenExpiresAt || new Date(doc.refreshTokenExpiresAt).getTime() <= Date.now()) {
      return undefined;
    }
    try {
      return decrypt(doc.refreshTokenEncrypted);
    } catch {
      return undefined;
    }
  }

  private static remember(token: UsableToken): string {
    this.cache = token;
    return token.idToken;
  }
}

export default BkashTokenService;
