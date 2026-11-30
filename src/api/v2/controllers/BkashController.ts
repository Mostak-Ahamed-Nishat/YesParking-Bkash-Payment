import { Request, Response } from "express";
import { ZodError } from "zod";
import { sendApiResponse } from "../../../utils/ResponseHandler";
import { logger } from "../../../lib/logger";
import { translate } from "../../../lib/translateHelper";
import CustomValidationError from "../../../utils/CustomValidationError";
import BkashPaymentService from "../services/BkashPaymentService";
import {
  BkashAdvancePaymentValidation,
  BkashDuePaymentValidation,
  BkashExtendPaymentValidation,
} from "../validations/BkashValidation";

/** P3-T2: payment endpoints are for users only; agents keep using the existing offline flow. */
const requireUserId = (req: Request): string => {
  if (String(req.query.jwtUserType).toLowerCase() === "agent") {
    throw new CustomValidationError(translate("validationError.unauthorized"));
  }
  return String(req.query.jwtUserId);
};

/** P3-T8: only validation issues and user-facing messages reach the client. */
const toErrorResponse = (error: unknown): { message: string; errors?: object } => {
  if (error instanceof ZodError) return { message: translate("validationError.common"), errors: error.issues };
  if (error instanceof CustomValidationError) return { message: error.message };
  logger.error({ error: error instanceof Error ? error.message : String(error) }, "[bkash] unexpected controller error");
  return { message: translate("common.faild") };
};

/**
 * Same response contract as the existing payment controllers (sendApiResponse envelope),
 * shared by every endpoint (DRY).
 */
const respond = async (res: Response, action: () => Promise<object>): Promise<void> => {
  try {
    const data = await action();
    sendApiResponse(res, { success: true, message: translate("common.successful"), data });
  } catch (error: unknown) {
    sendApiResponse(res, { success: false, status: 400, ...toErrorResponse(error) });
  }
};

// P3-T12: methods are passed to Express unbound, so they never use `this`
class BkashController {
  public static async advancePayment(req: Request, res: Response): Promise<void> {
    await respond(res, async () => {
      const userId = requireUserId(req);
      const input = BkashAdvancePaymentValidation().parse({ bookingId: req.params.bookingId, promocode: req.body?.promocode });
      return BkashPaymentService.initAdvancePayment(userId, input.bookingId, input.promocode);
    });
  }

  public static async extendPayment(req: Request, res: Response): Promise<void> {
    await respond(res, async () => {
      const userId = requireUserId(req);
      const input = BkashExtendPaymentValidation().parse({ bookingId: req.params.bookingId, package: req.body?.package });
      return BkashPaymentService.initExtendPayment(userId, input.bookingId, input.package);
    });
  }

  public static async duePayment(req: Request, res: Response): Promise<void> {
    await respond(res, async () => {
      const userId = requireUserId(req);
      const input = BkashDuePaymentValidation().parse({ bookingId: req.params.bookingId });
      return BkashPaymentService.initDuePayment(userId, input.bookingId);
    });
  }
}
export default BkashController;
