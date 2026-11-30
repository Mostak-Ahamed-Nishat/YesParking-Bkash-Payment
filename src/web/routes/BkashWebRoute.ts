import { Router } from "express";
import BkashWebController from "../controllers/BkashWebController";

// mounted at /web/bkash (public: bKash redirects the browser here)
const router = Router();
router.get("/callback", BkashWebController.callback);
router.get("/success/:transactionId", BkashWebController.success);
router.get("/failed/:transactionId", BkashWebController.failed);
router.get("/cancel/:transactionId", BkashWebController.cancel);
router.get("/pending/:transactionId", BkashWebController.pending);
export { router as BkashWebRoute };
