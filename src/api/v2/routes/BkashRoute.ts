import { Router } from "express";
import AuthenticateToken from "../../../middlewares/AuthMiddleware";
import BkashController from "../controllers/BkashController";

// mounted at /api/v2/bkash
const router = Router();
router.put("/bookings/:bookingId/advance-payment", AuthenticateToken, BkashController.advancePayment);
router.put("/bookings/:bookingId/extend-payment", AuthenticateToken, BkashController.extendPayment);
router.put("/bookings/:bookingId/extend-due-payment", AuthenticateToken, BkashController.duePayment);
export { router as BkashRoute };
