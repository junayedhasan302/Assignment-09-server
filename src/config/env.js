import "dotenv/config";

export const env = {
  port: Number(process.env.PORT) || 5000,
  nodeEnv: process.env.NODE_ENV || "development",
  mongodbUri: process.env.MONGODB_URI || "mongodb://127.0.0.1:27017",
  mongodbDbName: process.env.MONGODB_DB_NAME || "pforpizza",
  frontendUrl: process.env.FRONTEND_URL || "http://localhost:3000",
  corsOrigins: (
    process.env.CORS_ORIGINS ||
    "http://localhost:3000,http://127.0.0.1:3000,http://localhost:3001"
  )
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
  betterAuthUrl: process.env.BETTER_AUTH_URL || "http://localhost:3000",
  jwtIssuer: process.env.JWT_ISSUER || "http://localhost:3000",
  jwtAudience: process.env.JWT_AUDIENCE || "http://localhost:3000",
  stripeSecretKey: process.env.STRIPE_SECRET_KEY || "",
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET || "",
  stripePriceId: process.env.STRIPE_PRICE_ID || "",
  premiumPlanAmount: Number(process.env.PREMIUM_PLAN_AMOUNT) || 19.99,
  premiumPlanCurrency: process.env.PREMIUM_PLAN_CURRENCY || "usd",
  imgbbApiKey: process.env.IMGBB_API_KEY || "",
};
