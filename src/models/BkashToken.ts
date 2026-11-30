import { Schema, model, Document } from "mongoose";

/**
 * Single shared bKash access token for all API processes (bKash allows max 2 grant/refresh calls per hour).
 * Tokens are stored AES-256-GCM encrypted; idTokenHash lets a process invalidate exactly the token bKash rejected.
 */
export interface IBkashToken extends Document<string> {
  idTokenEncrypted?: string;
  idTokenHash?: string;
  refreshTokenEncrypted?: string;
  expiresAt?: Date;
  refreshTokenExpiresAt?: Date;
  lockOwner?: string;
  lockedUntil?: Date;
  /** grant/refresh attempts in the last hour, used to enforce the bKash limit */
  recentCalls: Date[];
}

const BkashTokenSchema = new Schema<IBkashToken>(
  {
    _id: {
      type: String,
    },
    idTokenEncrypted: {
      type: String,
    },
    idTokenHash: {
      type: String,
    },
    refreshTokenEncrypted: {
      type: String,
    },
    expiresAt: {
      type: Date,
    },
    refreshTokenExpiresAt: {
      type: Date,
    },
    lockOwner: {
      type: String,
    },
    lockedUntil: {
      type: Date,
    },
    recentCalls: {
      type: [Date],
      default: [],
    },
  },
  {
    timestamps: true,
  }
);
export const BkashToken = model<IBkashToken>("BkashToken", BkashTokenSchema);
