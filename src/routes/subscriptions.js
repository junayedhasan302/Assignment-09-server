import { Router } from "express";
import Stripe from "stripe";
import { env } from "../config/env.js";
import { verifyJwt, loadCurrentUser, requireRole } from "../middleware/auth.js";
import { isVendorPremiumActive } from "../utils/subscription.js";

const router = Router();

router.use(verifyJwt, loadCurrentUser, requireRole("vendor"));

/**
 * POST /api/subscriptions/checkout
 * Creates a Stripe Checkout Session for the authenticated vendor only.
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
    const hasPriceId =
      env.stripePriceId && !env.stripePriceId.startsWith("price_your_");

    const sessionConfig = {
      payment_method_types: ["card"],
      customer_email: req.user.email,
      metadata: {
        vendorId: String(req.user._id),
        plan: "premium",
      },
      success_url: `${env.frontendUrl}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${env.frontendUrl}/payment/cancel`,
    };

    if (hasPriceId) {
      sessionConfig.mode = "subscription";
      sessionConfig.line_items = [{ price: env.stripePriceId, quantity: 1 }];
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
      sessionId: session.id,
      url: session.url,
    });
  } catch (error) {
    return next(error);
  }
});

export default router;
