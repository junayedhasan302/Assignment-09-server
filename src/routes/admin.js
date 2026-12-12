import { Router } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { getCollections } from "../config/db.js";
import { verifyJwt, loadCurrentUser, requireRole } from "../middleware/auth.js";

const router = Router();

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const blockSchema = z.object({
  isBlocked: z.boolean(),
});

const menuStatusSchema = z.object({
  status: z.enum(["pending", "approved", "rejected", "inactive"]),
});

router.use(verifyJwt, loadCurrentUser, requireRole("admin"));

/**
 * GET /api/admin/users
 * Searchable & filterable list of registered users.
 */
router.get("/users", async (req, res, next) => {
  try {
    const { users } = getCollections();
    const { search = "", role = "", page = "1", limit = "20" } = req.query;

    const query = {};
    if (search && String(search).trim()) {
      const regex = new RegExp(escapeRegex(String(search).trim()), "i");
      query.$or = [{ name: regex }, { email: regex }, { businessName: regex }];
    }
    if (role && ["customer", "vendor", "admin"].includes(String(role))) {
      query.role = String(role);
    }

    const pageNum = Math.max(1, parseInt(String(page), 10) || 1);
    const limitNum = Math.min(50, Math.max(1, parseInt(String(limit), 10) || 20));
    const skip = (pageNum - 1) * limitNum;

    const [list, total] = await Promise.all([
      users.find(query).sort({ createdAt: -1 }).skip(skip).limit(limitNum).toArray(),
      users.countDocuments(query),
    ]);

    res.json({
      success: true,
      users: list,
      total,
      page: pageNum,
      totalPages: Math.max(1, Math.ceil(total / limitNum)),
    });
  } catch (error) {
    next(error);
  }
});

/**
 * PATCH /api/admin/users/:id/block
 * Optional user blocking toggle. Prevents blocking own admin account.
 */
router.patch("/users/:id/block", async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid user ID." });
    }

    const parsed = blockSchema.parse(req.body);
    if (req.user._id.equals(new ObjectId(id))) {
      return res.status(400).json({
        success: false,
        message: "You cannot block your own admin account.",
      });
    }

    const { users } = getCollections();
    const result = await users.findOneAndUpdate(
      { _id: new ObjectId(id) },
      { $set: { isBlocked: parsed.isBlocked, updatedAt: new Date() } },
      { returnDocument: "after" }
    );

    if (!result) {
      return res.status(404).json({ success: false, message: "User not found." });
    }

    return res.json({
      success: true,
      message: parsed.isBlocked ? "User blocked." : "User unblocked.",
      user: result,
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * GET /api/admin/menu
 * Lists all submitted menu items across all statuses.
 */
router.get("/menu", async (req, res, next) => {
  try {
    const { menuItems } = getCollections();
    const { search = "", status = "", category = "", page = "1", limit = "20" } = req.query;

    const match = {};
    if (search && String(search).trim()) {
      const regex = new RegExp(escapeRegex(String(search).trim()), "i");
      match.$or = [{ itemName: regex }, { location: regex }];
    }
    if (status && ["pending", "approved", "rejected", "inactive"].includes(String(status))) {
      match.status = String(status);
    }
    if (category && String(category).trim() && category !== "all") {
      match.category = String(category).trim();
    }

    const pageNum = Math.max(1, parseInt(String(page), 10) || 1);
    const limitNum = Math.min(50, Math.max(1, parseInt(String(limit), 10) || 20));
    const skip = (pageNum - 1) * limitNum;

    const [items, total] = await Promise.all([
      menuItems
        .aggregate([
          { $match: match },
          { $sort: { createdAt: -1 } },
          { $skip: skip },
          { $limit: limitNum },
          {
            $lookup: {
              from: "users",
              localField: "vendorId",
              foreignField: "_id",
              as: "vendorDoc",
            },
          },
          { $unwind: { path: "$vendorDoc", preserveNullAndEmptyArrays: true } },
          {
            $addFields: {
              vendor: {
                _id: "$vendorDoc._id",
                name: "$vendorDoc.name",
                email: "$vendorDoc.email",
                businessName: "$vendorDoc.businessName",
              },
            },
          },
          { $project: { vendorDoc: 0 } },
        ])
        .toArray(),
      menuItems.countDocuments(match),
    ]);

    res.json({
      success: true,
      items,
      total,
      page: pageNum,
      totalPages: Math.max(1, Math.ceil(total / limitNum)),
    });
  } catch (error) {
    next(error);
  }
});

/**
 * PATCH /api/admin/menu/:id/status
 * Approve, reject, or change published status of a menu item.
 */
router.patch("/menu/:id/status", async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid menu item ID." });
    }

    const parsed = menuStatusSchema.parse(req.body);
    const { menuItems } = getCollections();

    const updateOp =
      parsed.status === "rejected" || parsed.status === "inactive"
        ? { $set: { status: parsed.status, updatedAt: new Date() }, $unset: { freeSlot: "" } }
        : { $set: { status: parsed.status, updatedAt: new Date() } };

    const updated = await menuItems.findOneAndUpdate(
      { _id: new ObjectId(id) },
      updateOp,
      { returnDocument: "after" }
    );

    if (!updated) {
      return res.status(404).json({ success: false, message: "Menu item not found." });
    }

    return res.json({
      success: true,
      message: `Menu item marked as ${parsed.status}.`,
      item: updated,
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * DELETE /api/admin/menu/:id
 * Delete an inappropriate menu item.
 */
router.delete("/menu/:id", async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid menu item ID." });
    }

    const { menuItems } = getCollections();
    const result = await menuItems.deleteOne({ _id: new ObjectId(id) });

    if (result.deletedCount === 0) {
      return res.status(404).json({ success: false, message: "Menu item not found." });
    }

    return res.json({ success: true, message: "Menu item deleted by admin." });
  } catch (error) {
    return next(error);
  }
});

/**
 * GET /api/admin/transactions
 * Strictly read-only transaction log with vendor information.
 */
router.get("/transactions", async (_req, res, next) => {
  try {
    const { transactions } = getCollections();
    const list = await transactions
      .aggregate([
        { $sort: { createdAt: -1 } },
        {
          $lookup: {
            from: "users",
            localField: "vendorId",
            foreignField: "_id",
            as: "vendorDoc",
          },
        },
        { $unwind: { path: "$vendorDoc", preserveNullAndEmptyArrays: true } },
        {
          $addFields: {
            vendor: {
              _id: "$vendorDoc._id",
              name: "$vendorDoc.name",
              email: "$vendorDoc.email",
              businessName: "$vendorDoc.businessName",
            },
          },
        },
        { $project: { vendorDoc: 0 } },
      ])
      .toArray();

    res.json({ success: true, transactions: list });
  } catch (error) {
    next(error);
  }
});

export default router;
