import { Router } from "express";
import {
  verifyJWT,
  requireRole,
  requireApprovedSeller,
} from "../../middlewares/auth.middleware.js";
import { validateBody } from "../../middlewares/validate.middleware.js";
import { createRateLimiter } from "../../middlewares/rateLimit.middleware.js";
import {
  createCheckoutSession,
  createCheckoutSchema,
  verifyCheckoutSession,
  verifySessionSchema,
  getMyPayments,
  getSellerPayments,
  adminListTransactions,
} from "./payment.controller.js";

const paymentActionLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 15,
  message: "Too many payment requests. Please wait a moment and try again.",
});

const router = Router();

router.post(
  "/create-checkout-session",
  verifyJWT,
  paymentActionLimiter,
  validateBody(createCheckoutSchema),
  createCheckoutSession
);
router.post(
  "/verify-session",
  verifyJWT,
  paymentActionLimiter,
  validateBody(verifySessionSchema),
  verifyCheckoutSession
);

router.get("/my-payments", verifyJWT, getMyPayments);
router.get(
  "/seller-payments",
  verifyJWT,
  requireApprovedSeller,
  getSellerPayments
);
router.get("/admin/all", verifyJWT, requireRole("admin"), adminListTransactions);

export default router;
