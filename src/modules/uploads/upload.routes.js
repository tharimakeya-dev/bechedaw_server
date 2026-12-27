import { Router } from "express";
import multer from "multer";
import { verifyJWT } from "../../middlewares/auth.middleware.js";
import { createRateLimiter } from "../../middlewares/rateLimit.middleware.js";
import {
  uploadAvatarImage,
  uploadSingleImage,
  uploadMultipleImages,
} from "./upload.controller.js";

const ALLOWED_MIME_TYPES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
]);

const storage = multer.memoryStorage();

function createImageUpload(maxFileSizeBytes) {
  return multer({
    storage,
    limits: { fileSize: maxFileSizeBytes },
    fileFilter: (_req, file, cb) => {
      if (ALLOWED_MIME_TYPES.has(file.mimetype)) {
        cb(null, true);
      } else {
        const err = new Error("Only JPG, PNG, and WebP images are allowed.");
        err.statusCode = 400;
        cb(err);
      }
    },
  });
}

const avatarUpload = createImageUpload(2 * 1024 * 1024); // 2MB max for registration avatar
const standardUpload = createImageUpload(4 * 1024 * 1024); // 4MB max (Vercel-safe)

const publicAvatarLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 8,
  message: "Too many avatar uploads. Please wait a few minutes before retrying.",
});

const router = Router();

// Public upload allowed for registration avatar (strictly rate-limited & locked to avatars folder)
router.post("/avatar", publicAvatarLimiter, avatarUpload.single("image"), uploadAvatarImage);
router.post("/image", verifyJWT, standardUpload.single("image"), uploadSingleImage);
router.post(
  "/images",
  verifyJWT,
  standardUpload.array("images", 6),
  uploadMultipleImages
);

export default router;
