import { Router } from "express";
import Stripe from "stripe";
import { env } from "../config/env.js";
import { getCollections } from "../config/db.js";
import { verifyJwt, loadCurrentUser, requireRole } from "../middleware/auth.js";
import { isVendorPremiumActive } from "../utils/subscription.js";
import { handleStripeEvent } from "./webhooks.js";

const router = Router();
let testStripeClient = null;

export function setTestStripeClient(client) {
  testStripeClient = client;
}

function getStripeClient() {
  return testStripeClient || new Stripe(env.stripeSecretKey);
}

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
    if (!env.stripeSecretKey && !testStripeClient) {
      return res.status(503).json({
        success: false,
        message: "Stripe is not configured on the server.",
      });
    }

    if (!hasConfiguredPriceId()) {
      return res.status(503).json({
        success: false,
        message: "Stripe recurring price ID is not configured on the server.",
      });
    }

    if (isVendorPremiumActive(req.user)) {
      return res.status(400).json({
        success: false,
        message: "You already have an active Premium subscription.",
      });
    }

    const stripe = getStripeClient();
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
      mode: "subscription",
      payment_method_types: ["card"],
      customer: stripeCustomerId,
      line_items: [{ price: env.stripePriceId, quantity: 1 }],
      metadata: {
        vendorId: vendorIdStr,
        plan: "premium",
      },
      subscription_data: {
        metadata: {
          vendorId: vendorIdStr,
          plan: "premium",
        },
      },
      success_url: `${env.frontendUrl}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${env.frontendUrl}/payment/cancel`,
    };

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
 * POST /api/subscriptions/verify-session
 * Verifies a completed Stripe Checkout Session directly with Stripe and activates
 * the vendor's Premium plan idempotently (fallback when webhooks are delayed or unconfigured).
 */
router.post("/verify-session", async (req, res, next) => {
  try {
    if (!env.stripeSecretKey && !testStripeClient) {
      return res.status(503).json({
        success: false,
        message: "Stripe is not configured on the server.",
      });
    }

    const sessionId = typeof req.body?.sessionId === "string" ? req.body.sessionId.trim() : "";
    if (!sessionId) {
      return res.status(400).json({
        success: false,
        message: "Checkout session ID is required.",
      });
    }

    const stripe = getStripeClient();
    const session = await stripe.checkout.sessions.retrieve(sessionId);

    const sessionVendorId = session.metadata?.vendorId ? String(session.metadata.vendorId) : null;
    const sessionCustomerId = session.customer ? String(session.customer) : null;
    const ownsSession = sessionVendorId
      ? sessionVendorId === String(req.user._id)
      : Boolean(req.user.stripeCustomerId && sessionCustomerId === req.user.stripeCustomerId);

    if (!ownsSession) {
      return res.status(403).json({
        success: false,
        message: "Forbidden. This checkout session does not belong to your account.",
      });
    }

    if (session.mode !== "subscription" || !session.subscription) {
      return res.status(400).json({
        success: false,
        message: "Only recurring subscription checkout sessions can activate Vendor Premium.",
      });
    }

    if (session.metadata?.plan !== "premium") {
      return res.status(400).json({
        success: false,
        message: "Invalid subscription plan for this checkout session.",
      });
    }

    if (session.status !== "complete" || session.payment_status !== "paid") {
      return res.status(400).json({
        success: false,
        message: "Checkout session payment is not completed yet.",
      });
    }

    await handleStripeEvent(
      {
        type: "checkout.session.completed",
        data: { object: session },
      },
      stripe
    );

    const { users } = getCollections();
    const updatedUser = await users.findOne({ _id: req.user._id });

    return res.json({
      success: true,
      subscriptionPlan: updatedUser?.subscriptionPlan || "free",
      subscriptionStatus: updatedUser?.subscriptionStatus || "inactive",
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
