import express from "express";
import cors from "cors";
import helmet from "helmet";
import { env } from "./config/env.js";
import healthRoutes from "./routes/health.js";
import userRoutes from "./routes/users.js";
import menuRoutes from "./routes/menu.js";
import uploadRoutes from "./routes/upload.js";
import vendorRoutes from "./routes/vendor.js";
import statsRoutes from "./routes/stats.js";
import orderRoutes from "./routes/orders.js";
import adminRoutes from "./routes/admin.js";
import subscriptionRoutes from "./routes/subscriptions.js";
import webhookRoutes from "./routes/webhooks.js";
import { notFoundHandler, errorHandler } from "./middleware/errorHandler.js";

const app = express();

app.use(helmet());
app.use(
  cors({
    origin(origin, callback) {
      // Allow requests with no origin (e.g. curl, mobile apps, server-to-server)
      if (!origin) return callback(null, true);
      if (env.corsOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error("Not allowed by CORS"));
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  })
);

// Stripe webhook route (mounted before express.json() so raw body is preserved for signature verification)
app.use("/api/webhooks", webhookRoutes);

app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true }));

app.get("/", (_req, res) => {
  res.json({
    success: true,
    service: "pfp-server",
    message: "P For Pizza (PFP) API is running",
    health: "/api/health",
  });
});

app.use("/api", healthRoutes);
app.use("/api/users", userRoutes);
app.use("/api/menu", menuRoutes);
app.use("/api/upload", uploadRoutes);
app.use("/api/vendor", vendorRoutes);
app.use("/api/stats", statsRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/subscriptions", subscriptionRoutes);

app.use(notFoundHandler);
app.use(errorHandler);

export default app;
