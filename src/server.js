import app from "./app.js";
import { connectDB } from "./config/db.js";
import { env } from "./config/env.js";

async function startServer() {
  try {
    await connectDB();
    console.log("[MongoDB] Connected and indexes ensured.");

    app.listen(env.port, () => {
      console.log(`[P For Pizza Server] Running on http://localhost:${env.port} (${env.nodeEnv})`);
    });
  } catch (error) {
    console.error("[Startup Error] Failed to start server:", error);
    process.exit(1);
  }
}

startServer();
