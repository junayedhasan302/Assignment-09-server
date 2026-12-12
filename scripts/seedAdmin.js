import "dotenv/config";
import { connectDB, getCollections, closeDB } from "../src/config/db.js";

/**
 * Secure Admin Provisioning Script
 *
 * 1. Creates the admin user in Better Auth via the running Next.js /api/auth/sign-up/email endpoint
 *    (if not already registered) so password hashing matches Better Auth's exact algorithm.
 * 2. Upserts the corresponding `users` document in MongoDB with `role: "admin"`.
 *
 * Usage:
 *   Ensure the client (Next.js) and MongoDB are running, then set ADMIN_EMAIL, ADMIN_PASSWORD, ADMIN_NAME
 *   in server/.env and run: npm run seed:admin
 */
async function seedAdmin() {
  const name = process.env.ADMIN_NAME || "P For Pizza Admin";
  const email = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD || "";
  const betterAuthUrl = process.env.BETTER_AUTH_URL || "http://localhost:3000";

  if (!email || !password) {
    console.error("Error: ADMIN_EMAIL and ADMIN_PASSWORD must be set in server/.env");
    process.exit(1);
  }

  try {
    const db = await connectDB();
    const { users } = getCollections(db);

    // Register via Better Auth if user doesn't exist in Better Auth `user` collection
    const authUsersCol = db.collection("user");
    let authUser = await authUsersCol.findOne({ email });

    if (!authUser) {
      const response = await fetch(`${betterAuthUrl}/api/auth/sign-up/email`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: betterAuthUrl,
        },
        body: JSON.stringify({ name, email, password }),
      });

      if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Better Auth sign-up failed (${response.status}): ${errText}`);
      }

      authUser = await authUsersCol.findOne({ email });
    }

    const now = new Date();
    await users.updateOne(
      { email },
      {
        $set: {
          authUserId: authUser ? String(authUser._id || authUser.id) : undefined,
          name,
          email,
          role: "admin",
          isBlocked: false,
          subscriptionPlan: "free",
          subscriptionExpiresAt: null,
          updatedAt: now,
        },
        $setOnInsert: {
          image: "",
          createdAt: now,
        },
      },
      { upsert: true }
    );

    console.log(`[Seed Admin] Admin account ready for ${email}`);
  } catch (error) {
    console.error("[Seed Admin] Failed:", error.message);
    process.exit(1);
  } finally {
    await closeDB();
  }
}

seedAdmin();
