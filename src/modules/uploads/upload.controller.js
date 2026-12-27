import { cloudinary, isCloudinaryConfigured } from "../../config/cloudinary.js";

const ALLOWED_FOLDERS = new Set([
  "avatars",
  "listings",
  "categories",
  "documents",
  "general",
]);

function resolveSafeFolder(rawFolder, fallback = "general") {
  const candidate = typeof rawFolder === "string" ? rawFolder.trim().toLowerCase() : "";
  const safeName = ALLOWED_FOLDERS.has(candidate) ? candidate : fallback;
  return `bechedaw/${safeName}`;
}

function uploadBufferToCloudinary(buffer, folder = "bechedaw/general") {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder,
        resource_type: "image",
        allowed_formats: ["jpg", "jpeg", "png", "webp"],
        transformation: [
          { width: 1600, height: 1600, crop: "limit" },
          { quality: "auto", fetch_format: "auto" },
        ],
      },
      (error, result) => {
        if (error) return reject(error);
        resolve(result);
      }
    );
    stream.end(buffer);
  });
}

export async function uploadAvatarImage(req, res, next) {
  try {
    if (!isCloudinaryConfigured()) {
      return res.status(503).json({
        success: false,
        message:
          "Image upload service is temporarily unavailable. You can still paste an image URL.",
      });
    }

    if (!req.file) {
      return res
        .status(400)
        .json({ success: false, message: "No image file provided." });
    }

    const result = await uploadBufferToCloudinary(
      req.file.buffer,
      "bechedaw/avatars"
    );

    res.status(201).json({
      success: true,
      data: {
        url: result.secure_url,
        publicId: result.public_id,
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function uploadSingleImage(req, res, next) {
  try {
    if (!isCloudinaryConfigured()) {
      return res.status(503).json({
        success: false,
        message:
          "Image upload service is temporarily unavailable. You can still paste an image URL.",
      });
    }

    if (!req.file) {
      return res
        .status(400)
        .json({ success: false, message: "No image file provided." });
    }

    const folder = resolveSafeFolder(req.body?.folder, "general");
    const result = await uploadBufferToCloudinary(req.file.buffer, folder);

    res.status(201).json({
      success: true,
      data: {
        url: result.secure_url,
        publicId: result.public_id,
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function uploadMultipleImages(req, res, next) {
  try {
    if (!isCloudinaryConfigured()) {
      return res.status(503).json({
        success: false,
        message:
          "Image upload service is temporarily unavailable. You can still paste image URLs.",
      });
    }

    if (!req.files || req.files.length === 0) {
      return res
        .status(400)
        .json({ success: false, message: "No image files provided." });
    }

    const folder = resolveSafeFolder(req.body?.folder, "listings");
    const settled = await Promise.allSettled(
      req.files.map((file) => uploadBufferToCloudinary(file.buffer, folder))
    );

    const fulfilled = settled.filter((s) => s.status === "fulfilled");
    const rejected = settled.find((s) => s.status === "rejected");

    if (rejected) {
      // Roll back already uploaded assets so partial failures don't orphan media
      await Promise.allSettled(
        fulfilled.map((s) => cloudinary.uploader.destroy(s.value.public_id))
      );
      throw rejected.reason;
    }

    res.status(201).json({
      success: true,
      data: fulfilled.map((s) => ({
        url: s.value.secure_url,
        publicId: s.value.public_id,
      })),
    });
  } catch (err) {
    next(err);
  }
}
