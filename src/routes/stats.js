import { Router } from "express";
import { getCollections } from "../config/db.js";
import { verifyJwt, loadCurrentUser, requireRole } from "../middleware/auth.js";
import { isVendorPremiumActive } from "../utils/subscription.js";

const router = Router();

router.use(verifyJwt, loadCurrentUser);

/**
 * GET /api/stats/vendor
 */
router.get("/vendor", requireRole("vendor"), async (req, res, next) => {
  try {
    const { menuItems, orders } = getCollections();
    const vendorId = req.user._id;

    const [
      totalItems,
      activeItems,
      pendingItems,
      pendingOrders,
      acceptedOrders,
      rejectedOrders,
    ] = await Promise.all([
      menuItems.countDocuments({ vendorId }),
      menuItems.countDocuments({ vendorId, status: "approved" }),
      menuItems.countDocuments({ vendorId, status: "pending" }),
      orders.countDocuments({ vendorId, status: "pending" }),
      orders.countDocuments({ vendorId, status: "accepted" }),
      orders.countDocuments({ vendorId, status: "rejected" }),
    ]);

    res.json({
      success: true,
      stats: {
        totalItems,
        activeItems,
        pendingItems,
        pendingOrders,
        acceptedOrders,
        rejectedOrders,
        subscriptionPlan: isVendorPremiumActive(req.user) ? "premium" : "free",
        subscriptionExpiresAt: req.user.subscriptionExpiresAt || null,
      },
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/stats/customer
 */
router.get("/customer", requireRole("customer"), async (req, res, next) => {
  try {
    const { orders } = getCollections();
    const customerId = req.user._id;

    const [totalOrders, pendingOrders, acceptedOrders, rejectedOrders, cancelledOrders] =
      await Promise.all([
        orders.countDocuments({ customerId }),
        orders.countDocuments({ customerId, status: "pending" }),
        orders.countDocuments({ customerId, status: "accepted" }),
        orders.countDocuments({ customerId, status: "rejected" }),
        orders.countDocuments({ customerId, status: "cancelled" }),
      ]);

    res.json({
      success: true,
      stats: {
        totalOrders,
        pendingOrders,
        acceptedOrders,
        rejectedOrders,
        cancelledOrders,
      },
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/stats/admin
 */
router.get("/admin", requireRole("admin"), async (_req, res, next) => {
  try {
    const { users, menuItems, transactions } = getCollections();

    const [
      totalUsers,
      totalVendors,
      totalCustomers,
      totalMenuItems,
      pendingMenuItems,
      approvedMenuItems,
      totalTransactions,
    ] = await Promise.all([
      users.countDocuments({}),
      users.countDocuments({ role: "vendor" }),
      users.countDocuments({ role: "customer" }),
      menuItems.countDocuments({}),
      menuItems.countDocuments({ status: "pending" }),
      menuItems.countDocuments({ status: "approved" }),
      transactions.countDocuments({}),
    ]);

    res.json({
      success: true,
      stats: {
        totalUsers,
        totalVendors,
        totalCustomers,
        totalMenuItems,
        pendingMenuItems,
        approvedMenuItems,
        totalTransactions,
      },
    });
  } catch (error) {
    next(error);
  }
});

export default router;
