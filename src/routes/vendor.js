import { Router } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { getCollections } from "../config/db.js";
import { verifyJwt, loadCurrentUser, requireRole } from "../middleware/auth.js";
import {
  PIZZA_CATEGORIES,
  FREE_PLAN_ACTIVE_ITEM_LIMIT,
  isVendorPremiumActive,
} from "../utils/subscription.js";

const router = Router();

const createMenuItemSchema = z.object({
  itemName: z.string().trim().min(2, "Item name must be at least 2 characters.").max(120),
  category: z.enum(PIZZA_CATEGORIES),
  description: z.string().trim().min(10, "Description must be at least 10 characters.").max(1000),
  price: z.coerce.number().positive("Price must be greater than 0.").max(10000),
  location: z.string().trim().min(2, "Location is required.").max(120),
  images: z
    .array(z.string().trim().url("Each image must be a valid URL."))
    .min(1, "At least one item image is required.")
    .max(5),
});

const updateMenuItemSchema = createMenuItemSchema.partial().extend({
  availability: z.enum(["active", "inactive"]).optional(),
});

const FREE_SLOTS = Array.from({ length: FREE_PLAN_ACTIVE_ITEM_LIMIT }, (_, i) => i + 1);

async function getAvailableFreeSlots(menuItems, vendorId) {
  const activeDocs = await menuItems
    .find({ vendorId, status: { $in: ["pending", "approved"] } })
    .toArray();

  if (activeDocs.length >= FREE_PLAN_ACTIVE_ITEM_LIMIT) {
    return [];
  }

  const usedSlots = new Set(
    activeDocs.map((doc) => doc.freeSlot).filter((slot) => typeof slot === "number")
  );
  const remainingCapacity = FREE_PLAN_ACTIVE_ITEM_LIMIT - activeDocs.length;
  return FREE_SLOTS.filter((slot) => !usedSlots.has(slot)).slice(0, remainingCapacity);
}

router.use(verifyJwt, loadCurrentUser, requireRole("vendor"));

/**
 * GET /api/vendor/menu
 * Lists all menu items owned by the authenticated vendor.
 */
router.get("/menu", async (req, res, next) => {
  try {
    const { menuItems } = getCollections();
    const items = await menuItems
      .find({ vendorId: req.user._id })
      .sort({ createdAt: -1 })
      .toArray();

    res.json({
      success: true,
      items,
      isPremium: isVendorPremiumActive(req.user),
      freeLimit: FREE_PLAN_ACTIVE_ITEM_LIMIT,
    });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/vendor/menu
 * Creates a new menu item with default status 'pending'.
 * Enforces Free plan limit (max 3 pending/approved items).
 */
router.post("/menu", async (req, res, next) => {
  try {
    const parsed = createMenuItemSchema.parse(req.body);
    const { menuItems } = getCollections();

    const now = new Date();
    const baseItem = {
      vendorId: req.user._id,
      itemName: parsed.itemName,
      category: parsed.category,
      description: parsed.description,
      price: Number(parsed.price),
      location: parsed.location,
      images: parsed.images,
      status: "pending",
      createdAt: now,
      updatedAt: now,
    };

    if (!isVendorPremiumActive(req.user)) {
      const candidateSlots = await getAvailableFreeSlots(menuItems, req.user._id);
      let insertedItem = null;

      for (const slot of candidateSlots) {
        try {
          const itemWithSlot = { ...baseItem, freeSlot: slot };
          const result = await menuItems.insertOne(itemWithSlot);
          itemWithSlot._id = result.insertedId;
          insertedItem = itemWithSlot;
          break;
        } catch (insertErr) {
          if (insertErr?.code === 11000) continue;
          throw insertErr;
        }
      }

      if (!insertedItem) {
        return res.status(403).json({
          success: false,
          message: `Free plan is limited to ${FREE_PLAN_ACTIVE_ITEM_LIMIT} active or pending menu items. Upgrade to Premium for unlimited items.`,
        });
      }

      return res.status(201).json({
        success: true,
        message: "Menu item submitted for admin review.",
        item: insertedItem,
      });
    }

    const result = await menuItems.insertOne(baseItem);
    baseItem._id = result.insertedId;

    return res.status(201).json({
      success: true,
      message: "Menu item submitted for admin review.",
      item: baseItem,
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * PATCH /api/vendor/menu/:id
 * Updates a vendor's own menu item or toggles availability.
 */
router.patch("/menu/:id", async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid item ID." });
    }

    const parsed = updateMenuItemSchema.parse(req.body || {});
    const { menuItems } = getCollections();
    const item = await menuItems.findOne({ _id: new ObjectId(id) });

    if (!item) {
      return res.status(404).json({ success: false, message: "Menu item not found." });
    }

    if (!item.vendorId.equals(req.user._id)) {
      return res.status(403).json({
        success: false,
        message: "Forbidden. You can only modify your own menu items.",
      });
    }

    const updates = { updatedAt: new Date() };
    if (parsed.itemName !== undefined) updates.itemName = parsed.itemName;
    if (parsed.category !== undefined) updates.category = parsed.category;
    if (parsed.description !== undefined) updates.description = parsed.description;
    if (parsed.price !== undefined) updates.price = Number(parsed.price);
    if (parsed.location !== undefined) updates.location = parsed.location;
    if (parsed.images !== undefined) updates.images = parsed.images;

    if (parsed.availability !== undefined && item.status === "rejected") {
      return res.status(400).json({
        success: false,
        message: "Rejected menu items cannot be activated or marked inactive.",
      });
    }

    const unsetFields = {};
    if (parsed.availability === "inactive") {
      updates.status = "inactive";
      unsetFields.freeSlot = "";
    } else if (parsed.availability === "active" && item.status === "inactive") {
      updates.status = "pending";
      if (!isVendorPremiumActive(req.user)) {
        const candidateSlots = await getAvailableFreeSlots(menuItems, req.user._id);
        let reactivated = false;
        for (const slot of candidateSlots) {
          try {
            await menuItems.updateOne(
              { _id: item._id },
              { $set: { ...updates, freeSlot: slot } }
            );
            reactivated = true;
            break;
          } catch (updateErr) {
            if (updateErr?.code === 11000) continue;
            throw updateErr;
          }
        }
        if (!reactivated) {
          return res.status(403).json({
            success: false,
            message: `Free plan is limited to ${FREE_PLAN_ACTIVE_ITEM_LIMIT} active or pending menu items.`,
          });
        }
        const updatedItem = await menuItems.findOne({ _id: item._id });
        return res.json({
          success: true,
          message: "Menu item updated.",
          item: updatedItem,
        });
      }
    }

    const updateDoc =
      Object.keys(unsetFields).length > 0
        ? { $set: updates, $unset: unsetFields }
        : { $set: updates };
    await menuItems.updateOne({ _id: item._id }, updateDoc);
    const updatedItem = await menuItems.findOne({ _id: item._id });

    return res.json({
      success: true,
      message: "Menu item updated.",
      item: updatedItem,
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * DELETE /api/vendor/menu/:id
 * Deletes a vendor's own menu item.
 */
router.delete("/menu/:id", async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid item ID." });
    }

    const { menuItems } = getCollections();
    const item = await menuItems.findOne({ _id: new ObjectId(id) });

    if (!item) {
      return res.status(404).json({ success: false, message: "Menu item not found." });
    }

    if (!item.vendorId.equals(req.user._id)) {
      return res.status(403).json({
        success: false,
        message: "Forbidden. You can only delete your own menu items.",
      });
    }

    await menuItems.deleteOne({ _id: item._id });

    return res.json({
      success: true,
      message: "Menu item deleted.",
    });
  } catch (error) {
    return next(error);
  }
});

export default router;
