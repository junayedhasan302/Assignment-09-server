import { Router } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { getCollections } from "../config/db.js";
import { verifyJwt, loadCurrentUser, requireRole } from "../middleware/auth.js";

const router = Router();

const createOrderSchema = z.object({
  itemId: z.string().trim().min(1, "Menu item ID is required."),
  deliveryDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Delivery date must be in YYYY-MM-DD format."),
  deliveryAddress: z
    .string()
    .trim()
    .min(5, "Delivery address must be at least 5 characters.")
    .max(300),
  message: z.string().trim().max(500).optional(),
});

const vendorDecisionSchema = z.object({
  decision: z.enum(["accepted", "rejected"]),
  note: z.string().trim().max(300).optional(),
});

router.use(verifyJwt, loadCurrentUser);

/**
 * POST /api/orders
 * Customer places an order for an approved & active menu item.
 */
router.post("/", requireRole("customer"), async (req, res, next) => {
  try {
    const parsed = createOrderSchema.parse(req.body);
    if (!ObjectId.isValid(parsed.itemId)) {
      return res.status(400).json({ success: false, message: "Invalid menu item ID." });
    }

    const parsedDate = new Date(`${parsed.deliveryDate}T00:00:00.000Z`);
    if (
      Number.isNaN(parsedDate.getTime()) ||
      parsedDate.toISOString().slice(0, 10) !== parsed.deliveryDate
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid calendar delivery date.",
      });
    }

    const todayStr = new Date().toISOString().slice(0, 10);
    if (parsed.deliveryDate < todayStr) {
      return res.status(400).json({
        success: false,
        message: "Delivery date cannot be in the past.",
      });
    }

    const { menuItems, orders } = getCollections();
    const item = await menuItems.findOne({ _id: new ObjectId(parsed.itemId) });

    if (!item) {
      return res.status(404).json({ success: false, message: "Menu item not found." });
    }

    if (item.status !== "approved") {
      return res.status(400).json({
        success: false,
        message: "Only approved and active menu items can be ordered.",
      });
    }

    if (item.vendorId.equals(req.user._id)) {
      return res.status(403).json({
        success: false,
        message: "You cannot order your own menu item.",
      });
    }

    const duplicate = await orders.findOne({
      customerId: req.user._id,
      itemId: item._id,
      deliveryDate: parsed.deliveryDate,
      status: { $in: ["pending", "accepted"] },
    });

    if (duplicate) {
      return res.status(409).json({
        success: false,
        message:
          "You already have an active order for this item on the selected delivery date.",
      });
    }

    const now = new Date();
    const newOrder = {
      itemId: item._id,
      vendorId: item.vendorId,
      customerId: req.user._id,
      deliveryDate: parsed.deliveryDate,
      deliveryAddress: parsed.deliveryAddress,
      message: parsed.message || "",
      status: "pending",
      statusHistory: [
        {
          status: "pending",
          timestamp: now,
          actorRole: "customer",
          note: "Order placed by customer",
        },
      ],
      createdAt: now,
      updatedAt: now,
    };

    try {
      const result = await orders.insertOne(newOrder);
      newOrder._id = result.insertedId;
    } catch (insertErr) {
      if (insertErr?.code === 11000) {
        return res.status(409).json({
          success: false,
          message:
            "You already have an active order for this item on the selected delivery date.",
        });
      }
      throw insertErr;
    }

    return res.status(201).json({
      success: true,
      message: "Order placed successfully.",
      order: newOrder,
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * GET /api/orders/customer
 * Lists orders placed by the authenticated customer.
 */
router.get("/customer", requireRole("customer"), async (req, res, next) => {
  try {
    const { orders } = getCollections();
    const list = await orders
      .aggregate([
        { $match: { customerId: req.user._id } },
        { $sort: { createdAt: -1 } },
        {
          $lookup: {
            from: "menuItems",
            localField: "itemId",
            foreignField: "_id",
            as: "itemDoc",
          },
        },
        { $unwind: { path: "$itemDoc", preserveNullAndEmptyArrays: true } },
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
            item: {
              _id: "$itemDoc._id",
              itemName: "$itemDoc.itemName",
              price: "$itemDoc.price",
              images: "$itemDoc.images",
              category: "$itemDoc.category",
            },
            vendor: {
              _id: "$vendorDoc._id",
              name: "$vendorDoc.name",
              businessName: "$vendorDoc.businessName",
            },
          },
        },
        { $project: { itemDoc: 0, vendorDoc: 0 } },
      ])
      .toArray();

    res.json({ success: true, orders: list });
  } catch (error) {
    next(error);
  }
});

/**
 * PATCH /api/orders/:id/cancel
 * Allows a customer to cancel their own pending order.
 */
router.patch("/:id/cancel", requireRole("customer"), async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid order ID." });
    }

    const { orders } = getCollections();
    const order = await orders.findOne({ _id: new ObjectId(id) });

    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found." });
    }

    if (!order.customerId.equals(req.user._id)) {
      return res.status(403).json({
        success: false,
        message: "Forbidden. You can only cancel your own orders.",
      });
    }

    if (order.status !== "pending") {
      return res.status(400).json({
        success: false,
        message: `Cannot cancel an order that is already ${order.status}.`,
      });
    }

    const now = new Date();
    await orders.updateOne(
      { _id: order._id },
      {
        $set: { status: "cancelled", updatedAt: now },
        $push: {
          statusHistory: {
            status: "cancelled",
            timestamp: now,
            actorRole: "customer",
            note: "Cancelled by customer",
          },
        },
      }
    );

    const updated = await orders.findOne({ _id: order._id });
    return res.json({
      success: true,
      message: "Order cancelled.",
      order: updated,
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * GET /api/orders/vendor
 * Lists orders received by the authenticated vendor.
 */
router.get("/vendor", requireRole("vendor"), async (req, res, next) => {
  try {
    const { orders } = getCollections();
    const list = await orders
      .aggregate([
        { $match: { vendorId: req.user._id } },
        { $sort: { createdAt: -1 } },
        {
          $lookup: {
            from: "menuItems",
            localField: "itemId",
            foreignField: "_id",
            as: "itemDoc",
          },
        },
        { $unwind: { path: "$itemDoc", preserveNullAndEmptyArrays: true } },
        {
          $lookup: {
            from: "users",
            localField: "customerId",
            foreignField: "_id",
            as: "customerDoc",
          },
        },
        { $unwind: { path: "$customerDoc", preserveNullAndEmptyArrays: true } },
        {
          $addFields: {
            item: {
              _id: "$itemDoc._id",
              itemName: "$itemDoc.itemName",
              price: "$itemDoc.price",
              images: "$itemDoc.images",
            },
            customer: {
              _id: "$customerDoc._id",
              name: "$customerDoc.name",
              email: "$customerDoc.email",
            },
          },
        },
        { $project: { itemDoc: 0, customerDoc: 0 } },
      ])
      .toArray();

    res.json({ success: true, orders: list });
  } catch (error) {
    next(error);
  }
});

/**
 * PATCH /api/orders/:id/decision
 * Allows a vendor to accept or reject their own pending order once.
 */
router.patch("/:id/decision", requireRole("vendor"), async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid order ID." });
    }

    const parsed = vendorDecisionSchema.parse(req.body);
    const { orders } = getCollections();
    const order = await orders.findOne({ _id: new ObjectId(id) });

    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found." });
    }

    if (!order.vendorId.equals(req.user._id)) {
      return res.status(403).json({
        success: false,
        message: "Forbidden. You can only manage orders for your own menu items.",
      });
    }

    if (order.status !== "pending") {
      return res.status(400).json({
        success: false,
        message: `Order has already been ${order.status} and cannot be changed.`,
      });
    }

    const now = new Date();
    await orders.updateOne(
      { _id: order._id },
      {
        $set: { status: parsed.decision, updatedAt: now },
        $push: {
          statusHistory: {
            status: parsed.decision,
            timestamp: now,
            actorRole: "vendor",
            note:
              parsed.note ||
              (parsed.decision === "accepted"
                ? "Order accepted by vendor"
                : "Order rejected by vendor"),
          },
        },
      }
    );

    const updated = await orders.findOne({ _id: order._id });
    return res.json({
      success: true,
      message: `Order ${parsed.decision}.`,
      order: updated,
    });
  } catch (error) {
    return next(error);
  }
});

export default router;
