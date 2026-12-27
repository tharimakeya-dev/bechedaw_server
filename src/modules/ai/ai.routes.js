import { Router } from "express";
import { validateBody } from "../../middlewares/validate.middleware.js";
import { createRateLimiter } from "../../middlewares/rateLimit.middleware.js";
import { chatWithAssistant, aiChatSchema } from "./ai.controller.js";

const aiChatLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 12,
  message: "Too many AI assistant requests. Please wait a minute and try again.",
});

const router = Router();

router.post("/chat", aiChatLimiter, validateBody(aiChatSchema), chatWithAssistant);

export default router;
