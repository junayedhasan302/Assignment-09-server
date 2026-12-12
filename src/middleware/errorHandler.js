import { env } from "../config/env.js";

export function notFoundHandler(req, res) {
  res.status(404).json({
    success: false,
    message: `Route not found: ${req.method} ${req.originalUrl}`,
  });
}

export function errorHandler(err, req, res, _next) {
  const statusCode = err.statusCode || err.status || 500;

  if (env.nodeEnv !== "production" && statusCode >= 500) {
    console.error("[Server Error]", err);
  }

  // Handle Multer upload errors cleanly with HTTP 400
  if (err.name === "MulterError") {
    const msg =
      err.code === "LIMIT_FILE_SIZE"
        ? "Image file is too large. Maximum allowed size is 5MB."
        : err.message || "Invalid file upload.";
    return res.status(400).json({
      success: false,
      message: msg,
    });
  }

  // Handle Zod validation errors cleanly
  if (err.name === "ZodError") {
    return res.status(400).json({
      success: false,
      message: "Validation failed.",
      errors: err.errors?.map((e) => ({
        path: e.path.join("."),
        message: e.message,
      })),
    });
  }

  // Handle MongoDB duplicate key errors
  if (err.code === 11000) {
    return res.status(409).json({
      success: false,
      message: "A record with this unique value already exists.",
    });
  }

  const message =
    statusCode >= 500 && env.nodeEnv === "production"
      ? "Internal server error."
      : err.message || "Something went wrong.";

  return res.status(statusCode).json({
    success: false,
    message,
  });
}
