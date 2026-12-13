import express, { Router } from "express";
import { ObjectId } from "mongodb";
import Stripe from "stripe";
import { env } from "../config/env.js";
import { getCollections } from "../config/db.js";

const router = Router();

function toPeriodEndDate(unixSeconds, fallbackNow = new Date()) {
  if (typeof unixSeconds === "number" && unixSeconds > 0) {
    return new Date(unixSeconds * 1000);
  }
  return new Date(fallbackNow.getTime() + 30 * 24 * 60 * 60 * 1000);
}

async function resolveVendorObjectId({ vendorIdStr, subscriptionId, customerId }) {
  if (vendorIdStr && ObjectId.isValid(vendorIdStr)) {
    return new ObjectId(vendorIdStr);
  }

  const { users, transactions } = getCollections();
  if (subscriptionId) {
    const userBySub = await users.findOne({ stripeSubscriptionId: subscriptionId });
    if (userBySub) return userBySub._id;

    const txBySub = await transactions.findOne({ stripeSubscriptionId: subscriptionId });
    if (txBySub?.vendorId) return txBySub.vendorId;
  }

  if (customerId) {
    const userByCust = await users.findOne({ stripeCustomerId: customerId });
    if (userByCust) return userByCust._id;
  }

  return null;
}

/**
 * Processes a verified Stripe event idempotently.
 * Exported for unit/integration testing.
 */
export async function handleStripeEvent(event, stripeClient = null) {
  const { users, transactions } = getCollections();

  if (event.type === "checkout.session.completed") {
    const session = event.data.object;
    if (session.mode !== "subscription") {
      return {
        handled: false,
        reason: "Only recurring subscription checkout sessions can activate Vendor Premium",
      };
    }
    const subscriptionId = session.subscription ? String(session.subscription) : null;
    const customerId = session.customer ? String(session.customer) : null;
    const vendorId = await resolveVendorObjectId({
      vendorIdStr: session.metadata?.vendorId,
      subscriptionId,
      customerId,
    });

    if (!vendorId) {
      return { handled: false, reason: "Missing or invalid vendorId metadata" };
    }

    // Idempotency guard: never process the same Stripe Checkout Session twice
    const existingTx = await transactions.findOne({ stripeSessionId: session.id });
    if (existingTx) {
      return { handled: true, duplicate: true };
    }

    const isPaid = session.payment_status === "paid";
    const amount = session.amount_total ? session.amount_total / 100 : env.premiumPlanAmount;
    const currency = session.currency || env.premiumPlanCurrency;
    const now = new Date();

    let periodEndUnix = session.current_period_end || null;
    let subscriptionStatus = isPaid ? "active" : "pending";
    let cancelAtPeriodEnd = false;

    if (subscriptionId && stripeClient) {
      try {
        const sub = await stripeClient.subscriptions.retrieve(subscriptionId);
        if (sub?.current_period_end) periodEndUnix = sub.current_period_end;
        if (sub?.status) subscriptionStatus = sub.status;
        cancelAtPeriodEnd = Boolean(sub?.cancel_at_period_end);
      } catch {
        // Fallback to 30 days if Stripe retrieve is unavailable
      }
    }

    await transactions.insertOne({
      vendorId,
      plan: "premium",
      amount,
      currency,
      stripeSessionId: session.id,
      stripeCustomerId: customerId,
      stripeSubscriptionId: subscriptionId,
      status: isPaid ? "paid" : "pending",
      createdAt: now,
    });

    if (isPaid) {
      const expiresAt = toPeriodEndDate(periodEndUnix, now);
      await users.updateOne(
        { _id: vendorId },
        {
          $set: {
            subscriptionPlan: "premium",
            subscriptionStatus,
            cancelAtPeriodEnd,
            ...(customerId ? { stripeCustomerId: customerId } : {}),
            ...(subscriptionId ? { stripeSubscriptionId: subscriptionId } : {}),
            subscriptionExpiresAt: expiresAt,
            updatedAt: now,
          },
        }
      );
    }

    return { handled: true, duplicate: false };
  }

  if (event.type === "customer.subscription.updated") {
    const subscription = event.data.object;
    const subscriptionId = String(subscription.id);
    const customerId = subscription.customer ? String(subscription.customer) : null;
    const vendorId = await resolveVendorObjectId({
      vendorIdStr: subscription.metadata?.vendorId,
      subscriptionId,
      customerId,
    });

    if (!vendorId) {
      return { handled: false, reason: "Vendor not found for subscription update" };
    }

    const now = new Date();
    const periodEnd = toPeriodEndDate(subscription.current_period_end, now);
    const status = String(subscription.status || "active");
    const cancelAtPeriodEnd = Boolean(subscription.cancel_at_period_end);
    const keepsPremium =
      ["active", "trialing", "past_due"].includes(status) && periodEnd.getTime() > now.getTime();

    await users.updateOne(
      { _id: vendorId },
      {
        $set: {
          subscriptionPlan: keepsPremium ? "premium" : "free",
          subscriptionStatus: status,
          cancelAtPeriodEnd,
          ...(customerId ? { stripeCustomerId: customerId } : {}),
          stripeSubscriptionId: subscriptionId,
          subscriptionExpiresAt: keepsPremium ? periodEnd : null,
          updatedAt: now,
        },
      }
    );

    return { handled: true };
  }

  if (event.type === "invoice.payment_succeeded") {
    const invoice = event.data.object;
    const subscriptionId = invoice.subscription ? String(invoice.subscription) : null;
    const customerId = invoice.customer ? String(invoice.customer) : null;

    if (subscriptionId && invoice.billing_reason === "subscription_cycle") {
      const vendorId = await resolveVendorObjectId({
        vendorIdStr: invoice.subscription_details?.metadata?.vendorId,
        subscriptionId,
        customerId,
      });

      if (vendorId) {
        const renewalSessionId = `renewal_${invoice.id}`;
        const exists = await transactions.findOne({ stripeSessionId: renewalSessionId });
        if (!exists) {
          const now = new Date();
          const linePeriodEnd = invoice.lines?.data?.[0]?.period?.end || null;
          const expiresAt = toPeriodEndDate(linePeriodEnd, now);

          await transactions.insertOne({
            vendorId,
            plan: "premium",
            amount: invoice.amount_paid ? invoice.amount_paid / 100 : env.premiumPlanAmount,
            currency: invoice.currency || env.premiumPlanCurrency,
            stripeSessionId: renewalSessionId,
            stripeCustomerId: customerId,
            stripeSubscriptionId: subscriptionId,
            status: "paid",
            createdAt: now,
          });
          await users.updateOne(
            { _id: vendorId },
            {
              $set: {
                subscriptionPlan: "premium",
                subscriptionStatus: "active",
                cancelAtPeriodEnd: false,
                subscriptionExpiresAt: expiresAt,
                updatedAt: now,
              },
            }
          );
          return { handled: true, duplicate: false };
        }
        return { handled: true, duplicate: true };
      }
    }
    return { handled: true };
  }

  if (event.type === "invoice.payment_failed") {
    const invoice = event.data.object;
    const subscriptionId = invoice.subscription ? String(invoice.subscription) : null;
    const customerId = invoice.customer ? String(invoice.customer) : null;

    if (subscriptionId) {
      const vendorId = await resolveVendorObjectId({
        vendorIdStr: invoice.subscription_details?.metadata?.vendorId,
        subscriptionId,
        customerId,
      });

      if (vendorId) {
        const failedSessionId = `failed_${invoice.id}`;
        const exists = await transactions.findOne({ stripeSessionId: failedSessionId });
        if (!exists) {
          await transactions.insertOne({
            vendorId,
            plan: "premium",
            amount: invoice.amount_due ? invoice.amount_due / 100 : 0,
            currency: invoice.currency || "usd",
            stripeSessionId: failedSessionId,
            stripeCustomerId: customerId,
            stripeSubscriptionId: subscriptionId,
            status: "failed",
            createdAt: new Date(),
          });
        }

        await users.updateOne(
          { _id: vendorId },
          {
            $set: {
              subscriptionStatus: "past_due",
              updatedAt: new Date(),
            },
          }
        );

        return { handled: true, duplicate: Boolean(exists) };
      }
    }
    return { handled: true };
  }

  if (event.type === "customer.subscription.deleted") {
    const subscription = event.data.object;
    const subscriptionId = String(subscription.id);
    const customerId = subscription.customer ? String(subscription.customer) : null;
    const vendorId = await resolveVendorObjectId({
      vendorIdStr: subscription.metadata?.vendorId,
      subscriptionId,
      customerId,
    });

    if (vendorId) {
      await users.updateOne(
        { _id: vendorId },
        {
          $set: {
            subscriptionPlan: "free",
            subscriptionStatus: "canceled",
            cancelAtPeriodEnd: false,
            stripeSubscriptionId: null,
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
    const stripe = new Stripe(env.stripeSecretKey);
    try {
      event = stripe.webhooks.constructEvent(req.body, sig, env.stripeWebhookSecret);
    } catch (err) {
      return res.status(400).json({
        success: false,
        message: `Webhook signature verification failed: ${err.message}`,
      });
    }

    try {
      const result = await handleStripeEvent(event, stripe);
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
