import app from "../src/app.js";
import { connectDB } from "../src/config/db.js";

/**
 * Vercel Serverless Function entry point.
 * Ensures MongoDB is connected before delegating the raw request to Express.
 */
export default async function handler(req, res) {
  await connectDB();
  return app(req, res);
}
