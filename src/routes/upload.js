import { Router } from "express";
import multer from "multer";
import { env } from "../config/env.js";
import { verifyJwt, loadCurrentUser } from "../middleware/auth.js";

const router = Router();

const ALLOWED_MIMES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter(_req, file, cb) {
    if (!ALLOWED_MIMES.has(file.mimetype)) {
      const err = new Error("Only JPEG, PNG, WEBP, or GIF images are allowed.");
      err.statusCode = 400;
      return cb(err);
    }
    return cb(null, true);
  },
});

/**
 * POST /api/upload/image
 * Uploads a validated image buffer to ImgBB using the server-side IMGBB_API_KEY.
 */
router.post(
  "/image",
  verifyJwt,
  loadCurrentUser,
  upload.single("image"),
  async (req, res, next) => {
    try {
      if (!req.file) {
        return res.status(400).json({
          success: false,
          message: "No image file provided.",
        });
      }

      if (!env.imgbbApiKey) {
        return res.status(503).json({
          success: false,
          message: "ImgBB API key is not configured on the server.",
        });
      }

      const formData = new FormData();
      formData.append("image", req.file.buffer.toString("base64"));

      const response = await fetch(
        `https://api.imgbb.com/1/upload?key=${encodeURIComponent(env.imgbbApiKey)}`,
        {
          method: "POST",
          body: formData,
        }
      );

      const data = await response.json();
      if (!response.ok || !data?.success || !data?.data?.url) {
        return res.status(502).json({
          success: false,
          message: data?.error?.message || "Image upload to ImgBB failed.",
        });
      }

      return res.json({
        success: true,
        url: data.data.url,
        displayUrl: data.data.display_url || data.data.url,
      });
    } catch (error) {
      return next(error);
    }
  }
);

export default router;
