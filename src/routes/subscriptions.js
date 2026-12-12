import { Router } from "express";
import Stripe from "stripe";
import { env } from "../config/env.js";
import { getCollections } from "../config/db.js";
import { verifyJwt, loadCurrentUser, requireRole } from "../middleware/auth.js";
import { isVendorPremiumActive } from "../utils/subscription.js";

const router = Router();

router.use(verifyJwt, loadCurrentUser, requireRole("vendor"));

function hasConfiguredPriceId() {
  return Boolean(env.stripePriceId && !env.stripePriceId.startsWith("price_your_"));
}

/**
 * POST /api/subscriptions/checkout
 * Creates a Stripe Checkout Session for the authenticated vendor only.
 * Reuses or creates a Stripe Customer and uses mode: "subscription" when STRIPE_PRICE_ID is configured.
 */
router.post("/checkout", async (req, res, next) => {
  try {
    if (!env.stripeSecretKey) {
      return res.status(503).json({
        success: false,
        message: "Stripe is not configured on the server.",
      });
    }

    if (isVendorPremiumActive(req.user)) {
      return res.status(400).json({
        success: false,
        message: "You already have an active Premium subscription.",
      });
    }

    const stripe = new Stripe(env.stripeSecretKey);
    const { users } = getCollections();

    let stripeCustomerId = req.user.stripeCustomerId || null;
    if (!stripeCustomerId) {
      const customer = await stripe.customers.create({
        email: req.user.email,
        name: req.user.businessName || req.user.name || "PFP Vendor",
        metadata: {
          vendorId: String(req.user._id),
        },
      });
      stripeCustomerId = customer.id;
      await users.updateOne(
        { _id: req.user._id },
        { $set: { stripeCustomerId, updatedAt: new Date() } }
      );
    }

    const vendorIdStr = String(req.user._id);
    const sessionConfig = {
      payment_method_types: ["card"],
      customer: stripeCustomerId,
      metadata: {
        vendorId: vendorIdStr,
        plan: "premium",
      },
      success_url: `${env.frontendUrl}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${env.frontendUrl}/payment/cancel`,
    };

    if (hasConfiguredPriceId()) {
      sessionConfig.mode = "subscription";
      sessionConfig.line_items = [{ price: env.stripePriceId, quantity: 1 }];
      sessionConfig.subscription_data = {
        metadata: {
          vendorId: vendorIdStr,
          plan: "premium",
        },
      };
    } else {
      sessionConfig.mode = "payment";
      sessionConfig.line_items = [
        {
          price_data: {
            currency: env.premiumPlanCurrency,
            product_data: {
              name: "P For Pizza Vendor Premium Plan",
              description: "Unlimited active menu items & featured placement",
            },
            unit_amount: Math.round(env.premiumPlanAmount * 100),
          },
          quantity: 1,
        },
      ];
    }

    const session = await stripe.checkout.sessions.create(sessionConfig);

    return res.json({
      success: true,
      mode: sessionConfig.mode,
      sessionId: session.id,
      url: session.url,
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * POST /api/subscriptions/cancel
 * Schedules cancellation at the end of the current Stripe billing period (cancel_at_period_end: true).
 * Does not immediately revoke active Premium access.
 */
router.post("/cancel", async (req, res, next) => {
  try {
    if (!env.stripeSecretKey) {
      return res.status(503).json({
        success: false,
        message: "Stripe is not configured on the server.",
      });
    }

    if (!isVendorPremiumActive(req.user) || !req.user.stripeSubscriptionId) {
      return res.status(400).json({
        success: false,
        message: "No active recurring Stripe subscription found to cancel.",
      });
    }

    if (req.user.cancelAtPeriodEnd) {
      return res.status(400).json({
        success: false,
        message: "Your subscription is already scheduled to cancel at the end of the billing period.",
      });
    }

    const stripe = new Stripe(env.stripeSecretKey);
    const updatedSub = await stripe.subscriptions.update(req.user.stripeSubscriptionId, {
      cancel_at_period_end: true,
    });

    const periodEnd = updatedSub.current_period_end
      ? new Date(updatedSub.current_period_end * 1000)
      : req.user.subscriptionExpiresAt || null;

    const { users } = getCollections();
    await users.updateOne(
      { _id: req.user._id },
      {
        $set: {
          cancelAtPeriodEnd: true,
          subscriptionStatus: updatedSub.status || "active",
          ...(periodEnd ? { subscriptionExpiresAt: periodEnd } : {}),
          updatedAt: new Date(),
        },
      }
    );

    return res.json({
      success: true,
      message: "Subscription will cancel at the end of your current billing period.",
      cancelAtPeriodEnd: true,
      subscriptionExpiresAt: periodEnd,
    });
  } catch (error) {
    return next(error);
  }
});

export default router;
