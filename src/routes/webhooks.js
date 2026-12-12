import express, { Router } from "express";
import { ObjectId } from "mongodb";
import Stripe from "stripe";
import { env } from "../config/env.js";
import { getCollections } from "../config/db.js";

const router = Router();

/**
 * Processes a verified Stripe event idempotently.
 * Exported for unit/integration testing.
 */
export async function handleStripeEvent(event) {
  const { users, transactions } = getCollections();

  if (event.type === "checkout.session.completed") {
    const session = event.data.object;
    const vendorIdStr = session.metadata?.vendorId;
    if (!vendorIdStr || !ObjectId.isValid(vendorIdStr)) {
      return { handled: false, reason: "Missing or invalid vendorId metadata" };
    }

    // Idempotency guard: never process the same Stripe Checkout Session twice
    const existingTx = await transactions.findOne({ stripeSessionId: session.id });
    if (existingTx) {
      return { handled: true, duplicate: true };
    }

    const vendorId = new ObjectId(vendorIdStr);
    const isPaid = session.payment_status === "paid";
    const amount = session.amount_total ? session.amount_total / 100 : env.premiumPlanAmount;
    const currency = session.currency || env.premiumPlanCurrency;
    const now = new Date();

    await transactions.insertOne({
      vendorId,
      plan: "premium",
      amount,
      currency,
      stripeSessionId: session.id,
      stripeSubscriptionId: session.subscription ? String(session.subscription) : null,
      status: isPaid ? "paid" : "pending",
      createdAt: now,
    });

    if (isPaid) {
      const expiresAt = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
      await users.updateOne(
        { _id: vendorId },
        {
          $set: {
            subscriptionPlan: "premium",
            subscriptionExpiresAt: expiresAt,
            updatedAt: now,
          },
        }
      );
    }

    return { handled: true, duplicate: false };
  }

  if (event.type === "invoice.payment_succeeded") {
    const invoice = event.data.object;
    const subscriptionId = invoice.subscription ? String(invoice.subscription) : null;
    if (subscriptionId && invoice.billing_reason === "subscription_cycle") {
      const prevTx = await transactions.findOne({ stripeSubscriptionId: subscriptionId });
      if (prevTx) {
        const renewalSessionId = `renewal_${invoice.id}`;
        const exists = await transactions.findOne({ stripeSessionId: renewalSessionId });
        if (!exists) {
          const now = new Date();
          const expiresAt = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
          await transactions.insertOne({
            vendorId: prevTx.vendorId,
            plan: "premium",
            amount: invoice.amount_paid ? invoice.amount_paid / 100 : env.premiumPlanAmount,
            currency: invoice.currency || env.premiumPlanCurrency,
            stripeSessionId: renewalSessionId,
            stripeSubscriptionId: subscriptionId,
            status: "paid",
            createdAt: now,
          });
          await users.updateOne(
            { _id: prevTx.vendorId },
            {
              $set: {
                subscriptionPlan: "premium",
                subscriptionExpiresAt: expiresAt,
                updatedAt: now,
              },
            }
          );
        }
      }
    }
    return { handled: true };
  }

  if (event.type === "invoice.payment_failed") {
    const invoice = event.data.object;
    const subscriptionId = invoice.subscription ? String(invoice.subscription) : null;
    if (subscriptionId) {
      const prevTx = await transactions.findOne({ stripeSubscriptionId: subscriptionId });
      if (prevTx) {
        const failedSessionId = `failed_${invoice.id}`;
        const exists = await transactions.findOne({ stripeSessionId: failedSessionId });
        if (!exists) {
          await transactions.insertOne({
            vendorId: prevTx.vendorId,
            plan: "premium",
            amount: invoice.amount_due ? invoice.amount_due / 100 : 0,
            currency: invoice.currency || "usd",
            stripeSessionId: failedSessionId,
            stripeSubscriptionId: subscriptionId,
            status: "failed",
            createdAt: new Date(),
          });
        }
      }
    }
    return { handled: true };
  }

  if (event.type === "customer.subscription.deleted") {
    const subscription = event.data.object;
    const subscriptionId = String(subscription.id);
    const prevTx = await transactions.findOne({ stripeSubscriptionId: subscriptionId });

    if (prevTx) {
      await users.updateOne(
        { _id: prevTx.vendorId },
        {
          $set: {
            subscriptionPlan: "free",
            subscriptionExpiresAt: null,
            updatedAt: new Date(),
          },
        }
      );
    }
    return { handled: true };
  }

  return { handled: false, reason: `Unhandled event type: ${event.type}` };
}

/**
 * POST /api/webhooks/stripe
 * Mounted with express.raw() before express.json() to verify Stripe's signature.
 */
router.post(
  "/stripe",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    if (!env.stripeSecretKey || !env.stripeWebhookSecret) {
      return res.status(503).json({
        success: false,
        message: "Stripe webhook secrets are not configured.",
      });
    }

    const sig = req.headers["stripe-signature"];
    if (!sig) {
      return res.status(400).json({
        success: false,
        message: "Missing stripe-signature header.",
      });
    }

    let event;
    try {
      const stripe = new Stripe(env.stripeSecretKey);
      event = stripe.webhooks.constructEvent(req.body, sig, env.stripeWebhookSecret);
    } catch (err) {
      return res.status(400).json({
        success: false,
        message: `Webhook signature verification failed: ${err.message}`,
      });
    }

    try {
      const result = await handleStripeEvent(event);
      return res.json({ received: true, ...result });
    } catch (err) {
      return res.status(500).json({
        success: false,
        message: "Webhook processing error.",
      });
    }
  }
);

export default router;
