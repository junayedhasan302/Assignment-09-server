import { Router } from "express";
import { z } from "zod";
import { getCollections } from "../config/db.js";
import { verifyJwt, loadCurrentUser } from "../middleware/auth.js";
import { isVendorPremiumActive } from "../utils/subscription.js";

const router = Router();

const syncSchema = z.object({
  role: z.enum(["customer", "vendor"]).optional(),
  businessName: z.string().trim().max(120).optional(),
  name: z.string().trim().min(1).max(120).optional(),
  image: z.string().trim().url().optional().or(z.literal("")),
});

const updateProfileSchema = z
  .object({
    name: z.string().trim().min(2, "Name must be at least 2 characters.").max(120).optional(),
    image: z.string().trim().url("Profile image must be a valid URL.").optional().or(z.literal("")),
    businessName: z.string().trim().max(120).optional(),
  })
  .strict();

/**
 * POST /api/users/sync
 * Creates or retrieves the business user document for a Better Auth authenticated user.
 * Public registration can only assign 'customer' or 'vendor', never 'admin'.
 */
router.post("/sync", verifyJwt, async (req, res, next) => {
  try {
    const parsed = syncSchema.parse(req.body || {});
    const { users } = getCollections();

    const email = req.auth.email;
    const authUserId = req.auth.authUserId;

    const query = email
      ? { $or: [{ authUserId }, { email }] }
      : { authUserId };

    let existing = await users.findOne(query);

    if (existing) {
      if (existing.isBlocked) {
        return res.status(403).json({
          success: false,
          message: "Your account has been blocked by an administrator.",
        });
      }

      const incomingImage = parsed.image || req.auth.image || "";
      const syncUpdates = {};
      if (!existing.authUserId) {
        syncUpdates.authUserId = authUserId;
      }
      if (!existing.image && incomingImage) {
        syncUpdates.image = incomingImage;
      }

      if (Object.keys(syncUpdates).length > 0) {
        syncUpdates.updatedAt = new Date();
        await users.updateOne({ _id: existing._id }, { $set: syncUpdates });
        Object.assign(existing, syncUpdates);
      }

      if (existing.subscriptionPlan === "premium" && !isVendorPremiumActive(existing)) {
        await users.updateOne(
          { _id: existing._id },
          {
            $set: {
              subscriptionPlan: "free",
              subscriptionStatus: "expired",
              cancelAtPeriodEnd: false,
              subscriptionExpiresAt: null,
              updatedAt: new Date(),
            },
          }
        );
        existing.subscriptionPlan = "free";
        existing.subscriptionStatus = "expired";
        existing.cancelAtPeriodEnd = false;
        existing.subscriptionExpiresAt = null;
      }

      return res.json({
        success: true,
        user: existing,
      });
    }

    const assignedRole = parsed.role === "vendor" ? "vendor" : "customer";
    const now = new Date();

    const newUser = {
      authUserId,
      name: parsed.name || req.auth.name || "PFP User",
      email: email || `${authUserId}@users.pforpizza.local`,
      image: parsed.image || req.auth.image || "",
      role: assignedRole,
      isBlocked: false,
      ...(assignedRole === "vendor"
        ? { businessName: parsed.businessName || "" }
        : {}),
      subscriptionPlan: "free",
      subscriptionExpiresAt: null,
      createdAt: now,
      updatedAt: now,
    };

    const result = await users.insertOne(newUser);
    newUser._id = result.insertedId;

    return res.status(201).json({
      success: true,
      user: newUser,
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * GET /api/users/me
 * Returns the authenticated user's profile.
 */
router.get("/me", verifyJwt, loadCurrentUser, (req, res) => {
  res.json({
    success: true,
    user: req.user,
  });
});

/**
 * PATCH /api/users/me
 * Allows updating editable profile fields only (name, image, and businessName for vendors).
 * Never allows updating role, isBlocked, subscriptionPlan, or subscriptionExpiresAt.
 */
router.patch("/me", verifyJwt, loadCurrentUser, async (req, res, next) => {
  try {
    const parsed = updateProfileSchema.parse(req.body || {});
    const { users } = getCollections();

    const updates = { updatedAt: new Date() };
    if (parsed.name !== undefined) updates.name = parsed.name;
    if (parsed.image !== undefined) updates.image = parsed.image;
    if (parsed.businessName !== undefined && req.user.role === "vendor") {
      updates.businessName = parsed.businessName;
    }

    await users.updateOne({ _id: req.user._id }, { $set: updates });
    const updatedUser = await users.findOne({ _id: req.user._id });

    return res.json({
      success: true,
      message: "Profile updated successfully.",
      user: updatedUser,
    });
  } catch (error) {
    return next(error);
  }
});

export default router;
