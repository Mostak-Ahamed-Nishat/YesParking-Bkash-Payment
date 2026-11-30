import { Request, Response } from "express";
import { logger } from "../../lib/logger";
import BkashPaymentService, { CallbackResult } from "../../api/v2/services/BkashPaymentService";
import { BkashCallbackValidation } from "../../api/v2/validations/BkashValidation";

const PAGE_TITLE = "Yes Parking";
const UNKNOWN_TRANSACTION = "unknown";

// P4-T11: fixed relative targets; the id comes from our DB, never from the query string
const resultUrl = (result: CallbackResult, transactionId?: string): string =>
  `/web/bkash/${result}/${encodeURIComponent(transactionId ?? UNKNOWN_TRANSACTION)}`;

/** Result pages only render; they never change data. */
const renderPage = (res: Response, view: string): void => {
  res.set("Cache-Control", "no-store"); // P4-T13
  res.render(view, { pageTitle: PAGE_TITLE });
};

// P3-T12: methods are passed to Express unbound, so they never use `this`
class BkashWebController {
  /**
   * bKash redirect target (callbackURL). Always answers with a redirect, even on error (P4-T10).
   *
   * @param {Request} req - query: paymentID, status
   * @param {Response} res - redirect to a result page
   * @return {Promise<void>}
   */
  public static async callback(req: Request, res: Response): Promise<void> {
    let target = resultUrl("failed");
    try {
      // P4-T8: invalid input changes nothing
      const input = BkashCallbackValidation().safeParse(req.query);
      if (input.success) {
        const outcome = await BkashPaymentService.handleCallback(
          input.data.paymentID,
          input.data.status,
          input.data.signature
        );
        target = resultUrl(outcome.result, outcome.transactionId);
      } else {
        logger.warn("[bkash] callback with invalid parameters");
      }
    } catch (error) {
      logger.error({ error: error instanceof Error ? error.message : String(error) }, "[bkash] callback error");
    }
    res.set("Cache-Control", "no-store");
    res.redirect(target);
  }

  public static async success(req: Request, res: Response): Promise<void> {
    renderPage(res, "paymentSuccess");
  }

  public static async failed(req: Request, res: Response): Promise<void> {
    renderPage(res, "paymentFailed");
  }

  public static async cancel(req: Request, res: Response): Promise<void> {
    renderPage(res, "paymentCancel");
  }

  public static async pending(req: Request, res: Response): Promise<void> {
    renderPage(res, "bkashPaymentPending");
  }
}
export default BkashWebController;
