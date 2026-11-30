export type GatewayOutcome<T> =
  | { outcome: "ok"; data: T; raw: object }
  | { outcome: "failed"; code: string; message: string; raw: object }
  | { outcome: "unknown"; error: string; raw?: object };

export interface CreatePaymentInput {
  amount: number;
  invoiceNumber: string;
  payerReference: string;
}

export const INVOICE_PATTERN = /^[A-Za-z0-9-]{1,50}$/;
export const PAYMENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;
export const PAYER_REFERENCE_PATTERN = /^[A-Za-z0-9+-]{1,50}$/;
export const SECRET_KEYS = new Set(["app_key", "app_secret", "username", "password", "id_token", "refresh_token", "authorization", "x-app-key"]);
export const JSON_HEADERS = { "Content-Type": "application/json", Accept: "application/json" };
// v2 error bodies use externalCode/errorMessageEn; token endpoints use statusCode/statusMessage
export const ERROR_CODE_KEYS = ["externalCode", "statusCode", "errorCode"];
export const ERROR_MESSAGE_KEYS = ["errorMessageEn", "statusMessage", "errorMessage", "message"];
export const SUCCESS_CODE = "0000";
