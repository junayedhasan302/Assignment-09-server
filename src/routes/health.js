import { Router } from "express";

const router = Router();

router.get("/health", (_req, res) => {
  res.json({
    success: true,
    service: "pizzahub-server",
    status: "ok",
    timestamp: new Date().toISOString(),
  });
});

export default router;
