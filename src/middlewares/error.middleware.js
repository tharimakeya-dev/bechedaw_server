import { env } from "../config/env.js";

export function notFoundHandler(req, res) {
  res.status(404).json({
    success: false,
    message: `API route not found: ${req.method} ${req.originalUrl}`,
  });
}

export function errorHandler(err, _req, res, _next) {
  console.error("[Server Error]", err);

  if (err?.name === "CastError") {
    return res.status(400).json({
      success: false,
      message: "Invalid resource identifier format.",
    });
  }

  if (err?.name === "ValidationError") {
    const firstMsg =
      Object.values(err.errors || {})[0]?.message || "Validation failed.";
    return res.status(400).json({
      success: false,
      message: firstMsg,
    });
  }

  if (err?.name === "MulterError") {
    const isSize = err.code === "LIMIT_FILE_SIZE";
    return res.status(isSize ? 413 : 400).json({
      success: false,
      message: isSize
        ? "Image file exceeds the maximum allowed size."
        : err.message || "Invalid file upload.",
    });
  }

  if (err?.code === 11000) {
    const field = Object.keys(err.keyPattern || {})[0] || "field";
    return res.status(409).json({
      success: false,
      message: `Duplicate value for ${field}. Record already exists.`,
    });
  }

  const statusCode = err?.statusCode || err?.status || 500;
  const safeMessage =
    statusCode >= 500 && env.isProd
      ? "Internal server error. Please try again later."
      : err?.message || "Internal server error. Please try again later.";

  res.status(statusCode).json({
    success: false,
    message: safeMessage,
  });
}
