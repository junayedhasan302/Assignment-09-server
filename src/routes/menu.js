import { Router } from "express";
import { ObjectId } from "mongodb";
import { getCollections } from "../config/db.js";
import { optionalAuth } from "../middleware/auth.js";

const router = Router();

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildVendorLookupStages() {
  const now = new Date();
  const activePremiumCond = {
    $and: [
      { $eq: ["$vendorDoc.subscriptionPlan", "premium"] },
      {
        $or: [
          { $eq: ["$vendorDoc.subscriptionExpiresAt", null] },
          { $not: ["$vendorDoc.subscriptionExpiresAt"] },
          { $gt: ["$vendorDoc.subscriptionExpiresAt", now] },
        ],
      },
    ],
  };

  return [
    {
      $lookup: {
        from: "users",
        localField: "vendorId",
        foreignField: "_id",
        as: "vendorDoc",
      },
    },
    {
      $unwind: {
        path: "$vendorDoc",
        preserveNullAndEmptyArrays: true,
      },
    },
    {
      $addFields: {
        vendor: {
          _id: "$vendorDoc._id",
          name: "$vendorDoc.name",
          businessName: "$vendorDoc.businessName",
          image: "$vendorDoc.image",
          subscriptionPlan: {
            $cond: [activePremiumCond, "premium", "free"],
          },
        },
        isPremiumVendor: {
          $cond: [activePremiumCond, 1, 0],
        },
      },
    },
    {
      $project: {
        vendorDoc: 0,
      },
    },
  ];
}

/**
 * GET /api/menu/featured
 * Public endpoint returning at least 6 approved & active menu items,
 * prioritizing Premium vendors.
 */
router.get("/featured", async (_req, res, next) => {
  try {
    const { menuItems } = getCollections();

    const items = await menuItems
      .aggregate([
        { $match: { status: "approved" } },
        ...buildVendorLookupStages(),
        { $sort: { isPremiumVendor: -1, createdAt: -1 } },
        { $limit: 6 },
      ])
      .toArray();

    res.json({
      success: true,
      items,
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/menu
 * Public browse endpoint with search, category, location, sorting, and pagination.
 * Only returns items with status === "approved".
 */
router.get("/", async (req, res, next) => {
  try {
    const { menuItems } = getCollections();
    const {
      search = "",
      category = "",
      location = "",
      sort = "newest",
      page = "1",
      limit = "9",
    } = req.query;

    const match = { status: "approved" };

    if (search && String(search).trim()) {
      const regex = new RegExp(escapeRegex(String(search).trim()), "i");
      match.$or = [
        { itemName: regex },
        { description: regex },
        { category: regex },
        { location: regex },
      ];
    }

    if (category && String(category).trim() && category !== "all") {
      match.category = String(category).trim();
    }

    if (location && String(location).trim() && location !== "all") {
      match.location = new RegExp(
        `^${escapeRegex(String(location).trim())}$`,
        "i"
      );
    }

    const pageNum = Math.max(1, parseInt(String(page), 10) || 1);
    const limitNum = Math.min(24, Math.max(1, parseInt(String(limit), 10) || 9));
    const skip = (pageNum - 1) * limitNum;

    let sortStage = { isPremiumVendor: -1, createdAt: -1 };
    if (sort === "price_asc") {
      sortStage = { price: 1, createdAt: -1 };
    } else if (sort === "price_desc") {
      sortStage = { price: -1, createdAt: -1 };
    }

    const [items, total, locations] = await Promise.all([
      menuItems
        .aggregate([
          { $match: match },
          ...buildVendorLookupStages(),
          { $sort: sortStage },
          { $skip: skip },
          { $limit: limitNum },
        ])
        .toArray(),
      menuItems.countDocuments(match),
      menuItems.distinct("location", { status: "approved" }),
    ]);

    res.json({
      success: true,
      items,
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.max(1, Math.ceil(total / limitNum)),
      locations: locations.filter(Boolean).sort(),
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/menu/:id
 * Public item details endpoint. Only approved items are publicly accessible.
 * Owning vendors and admins may view non-approved items.
 */
router.get("/:id", optionalAuth, async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid menu item ID.",
      });
    }

    const { menuItems } = getCollections();
    const results = await menuItems
      .aggregate([
        { $match: { _id: new ObjectId(id) } },
        ...buildVendorLookupStages(),
      ])
      .toArray();

    const item = results[0];
    if (!item) {
      return res.status(404).json({
        success: false,
        message: "Menu item not found.",
      });
    }

    if (item.status !== "approved") {
      const isAdmin = req.user?.role === "admin";
      const isOwningVendor =
        req.user?.role === "vendor" &&
        String(item.vendorId) === String(req.user._id);

      if (!isAdmin && !isOwningVendor) {
        return res.status(404).json({
          success: false,
          message: "Menu item not found or currently unavailable.",
        });
      }
    }

    return res.json({
      success: true,
      item,
    });
  } catch (error) {
    return next(error);
  }
});

export default router;
