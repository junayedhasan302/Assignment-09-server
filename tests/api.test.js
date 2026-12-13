import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { ObjectId } from "mongodb";
import app from "../src/app.js";
import { setTestDB } from "../src/config/db.js";
import { setJwtVerifier } from "../src/middleware/auth.js";
import { handleStripeEvent } from "../src/routes/webhooks.js";
import { setTestStripeClient } from "../src/routes/subscriptions.js";
import { env } from "../src/config/env.js";

/**
 * Lightweight in-memory MongoDB collection mock for deterministic API & security testing.
 */
function createMemoryCollection(name = "") {
  const docs = [];

  function assertUniqueConstraints(candidate, ignoreIdx = -1) {
    if (name === "menuItems") {
      const isActiveSlot =
        typeof candidate.freeSlot === "number" &&
        ["pending", "approved"].includes(candidate.status);
      if (isActiveSlot) {
        const conflict = docs.some(
          (d, i) =>
            i !== ignoreIdx &&
            String(d.vendorId) === String(candidate.vendorId) &&
            d.freeSlot === candidate.freeSlot &&
            ["pending", "approved"].includes(d.status)
        );
        if (conflict) {
          const err = new Error("Duplicate freeSlot for vendor");
          err.code = 11000;
          throw err;
        }
      }
    }

    if (name === "orders") {
      if (["pending", "accepted"].includes(candidate.status)) {
        const conflict = docs.some(
          (d, i) =>
            i !== ignoreIdx &&
            String(d.customerId) === String(candidate.customerId) &&
            String(d.itemId) === String(candidate.itemId) &&
            d.deliveryDate === candidate.deliveryDate &&
            ["pending", "accepted"].includes(d.status)
        );
        if (conflict) {
          const err = new Error("Duplicate active order");
          err.code = 11000;
          throw err;
        }
      }
    }
  }

  function matches(doc, query = {}) {
    return Object.entries(query).every(([key, val]) => {
      if (key === "$or" && Array.isArray(val)) {
        return val.some((sub) => matches(doc, sub));
      }
      const docVal = doc[key];
      if (val && typeof val === "object" && !ObjectId.isValid(val) && !(val instanceof ObjectId)) {
        if ("$in" in val) {
          return val.$in.some((item) => String(item) === String(docVal));
        }
      }
      if (val instanceof ObjectId || docVal instanceof ObjectId) {
        return String(docVal) === String(val);
      }
      return docVal === val;
    });
  }

  return {
    _docs: docs,
    async findOne(query = {}) {
      return docs.find((d) => matches(d, query)) || null;
    },
    async insertOne(doc) {
      const _id = doc._id || new ObjectId();
      const inserted = { ...doc, _id };
      assertUniqueConstraints(inserted);
      docs.push(inserted);
      return { insertedId: _id };
    },
    async updateOne(query, update) {
      const idx = docs.findIndex((d) => matches(d, query));
      if (idx === -1) return { matchedCount: 0, modifiedCount: 0 };
      const next = { ...docs[idx] };
      if (update.$set) Object.assign(next, update.$set);
      if (update.$unset) {
        for (const k of Object.keys(update.$unset)) {
          delete next[k];
        }
      }
      assertUniqueConstraints(next, idx);
      docs[idx] = next;
      if (update.$push) {
        for (const [k, v] of Object.entries(update.$push)) {
          if (!Array.isArray(docs[idx][k])) docs[idx][k] = [];
          docs[idx][k].push(v);
        }
      }
      return { matchedCount: 1, modifiedCount: 1 };
    },
    async findOneAndUpdate(query, update) {
      const idx = docs.findIndex((d) => matches(d, query));
      if (idx === -1) return null;
      const next = { ...docs[idx] };
      if (update.$set) Object.assign(next, update.$set);
      if (update.$unset) {
        for (const k of Object.keys(update.$unset)) {
          delete next[k];
        }
      }
      assertUniqueConstraints(next, idx);
      docs[idx] = next;
      return docs[idx];
    },
    async deleteOne(query) {
      const idx = docs.findIndex((d) => matches(d, query));
      if (idx === -1) return { deletedCount: 0 };
      docs.splice(idx, 1);
      return { deletedCount: 1 };
    },
    async countDocuments(query = {}) {
      return docs.filter((d) => matches(d, query)).length;
    },
    find(query = {}) {
      let filtered = docs.filter((d) => matches(d, query));
      const chain = {
        sort() {
          return chain;
        },
        skip(n) {
          filtered = filtered.slice(n);
          return chain;
        },
        limit(n) {
          filtered = filtered.slice(0, n);
          return chain;
        },
        async toArray() {
          return filtered;
        },
      };
      return chain;
    },
    aggregate(pipeline = []) {
      return {
        async toArray() {
          let result = [...docs];
          for (const stage of pipeline) {
            if (stage.$match) {
              result = result.filter((d) => matches(d, stage.$match));
            }
          }
          return result;
        },
      };
    },
  };
}

function createMemoryDB() {
  const cols = {
    users: createMemoryCollection("users"),
    menuItems: createMemoryCollection("menuItems"),
    orders: createMemoryCollection("orders"),
    transactions: createMemoryCollection("transactions"),
  };
  return {
    cols,
    collection(name) {
      return cols[name];
    },
  };
}

describe("PizzaHub Backend Security & Business Logic Tests", () => {
  let server;
  let baseUrl;
  let memDb;

  const TOKENS = {
    customer: { sub: "auth-cust-1", email: "customer@test.com", name: "Cust One" },
    vendor1: { sub: "auth-vend-1", email: "vendor1@test.com", name: "Vendor One" },
    vendor2: { sub: "auth-vend-2", email: "vendor2@test.com", name: "Vendor Two" },
    admin: { sub: "auth-admin-1", email: "admin@test.com", name: "Admin One" },
    blocked: { sub: "auth-blocked-1", email: "blocked@test.com", name: "Blocked User" },
  };

  before(async () => {
    setJwtVerifier(async (token) => {
      if (TOKENS[token]) return TOKENS[token];
      throw new Error("Invalid token");
    });

    await new Promise((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}/api`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(async () => {
    memDb = createMemoryDB();
    setTestDB(memDb);

    await memDb.cols.users.insertOne({
      _id: new ObjectId(),
      authUserId: "auth-cust-1",
      email: "customer@test.com",
      name: "Cust One",
      role: "customer",
      isBlocked: false,
      subscriptionPlan: "free",
    });

    await memDb.cols.users.insertOne({
      _id: new ObjectId(),
      authUserId: "auth-vend-1",
      email: "vendor1@test.com",
      name: "Vendor One",
      role: "vendor",
      isBlocked: false,
      subscriptionPlan: "free",
    });

    await memDb.cols.users.insertOne({
      _id: new ObjectId(),
      authUserId: "auth-vend-2",
      email: "vendor2@test.com",
      name: "Vendor Two",
      role: "vendor",
      isBlocked: false,
      subscriptionPlan: "free",
    });

    await memDb.cols.users.insertOne({
      _id: new ObjectId(),
      authUserId: "auth-admin-1",
      email: "admin@test.com",
      name: "Admin One",
      role: "admin",
      isBlocked: false,
      subscriptionPlan: "free",
    });

    await memDb.cols.users.insertOne({
      _id: new ObjectId(),
      authUserId: "auth-blocked-1",
      email: "blocked@test.com",
      name: "Blocked User",
      role: "customer",
      isBlocked: true,
      subscriptionPlan: "free",
    });
  });

  it("rejects unauthenticated requests with 401 and blocked users with 403", async () => {
    const resNoAuth = await fetch(`${baseUrl}/users/me`);
    assert.equal(resNoAuth.status, 401);

    const resBadToken = await fetch(`${baseUrl}/users/me`, {
      headers: { Authorization: "Bearer invalid-token" },
    });
    assert.equal(resBadToken.status, 401);

    const resBlocked = await fetch(`${baseUrl}/users/me`, {
      headers: { Authorization: "Bearer blocked" },
    });
    assert.equal(resBlocked.status, 403);
  });

  it("prevents public registration from assigning admin role and blocks self role escalation", async () => {
    TOKENS.newuser = { sub: "auth-new-1", email: "new@test.com", name: "New User" };
    const syncRes = await fetch(`${baseUrl}/users/sync`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer newuser",
      },
      body: JSON.stringify({ role: "admin" }),
    });
    assert.equal(syncRes.status, 400);

    const patchRes = await fetch(`${baseUrl}/users/me`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer customer",
      },
      body: JSON.stringify({ role: "admin", subscriptionPlan: "premium" }),
    });
    assert.equal(patchRes.status, 400);
  });

  it("enforces role-based authorization (403) across customer, vendor, and admin routes", async () => {
    const custOnAdmin = await fetch(`${baseUrl}/admin/users`, {
      headers: { Authorization: "Bearer customer" },
    });
    assert.equal(custOnAdmin.status, 403);

    const vendOnAdmin = await fetch(`${baseUrl}/admin/users`, {
      headers: { Authorization: "Bearer vendor1" },
    });
    assert.equal(vendOnAdmin.status, 403);

    const custOnVendor = await fetch(`${baseUrl}/vendor/menu`, {
      headers: { Authorization: "Bearer customer" },
    });
    assert.equal(custOnVendor.status, 403);
  });

  it("enforces Free plan 3-item limit and vendor ownership", async () => {
    const sampleItem = {
      itemName: "Classic Pepperoni",
      category: "Classic Pizzas",
      description: "Crispy pepperoni with mozzarella and tomato sauce.",
      price: 15.99,
      location: "Brooklyn",
      images: ["https://i.ibb.co/example/pizza.jpg"],
    };

    for (let i = 1; i <= 3; i++) {
      const res = await fetch(`${baseUrl}/vendor/menu`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer vendor1",
        },
        body: JSON.stringify({ ...sampleItem, itemName: `Pizza ${i}` }),
      });
      assert.equal(res.status, 201);
    }

    // 4th item on Free plan must be rejected with 403
    const res4th = await fetch(`${baseUrl}/vendor/menu`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer vendor1",
      },
      body: JSON.stringify({ ...sampleItem, itemName: "Pizza 4" }),
    });
    assert.equal(res4th.status, 403);

    // Vendor 2 cannot delete Vendor 1's item
    const vendor1Item = memDb.cols.menuItems._docs[0];
    const deleteOther = await fetch(`${baseUrl}/vendor/menu/${vendor1Item._id}`, {
      method: "DELETE",
      headers: { Authorization: "Bearer vendor2" },
    });
    assert.equal(deleteOther.status, 403);
  });

  it("enforces order business rules: no duplicate active orders, pending-only cancel & vendor decision", async () => {
    const vendor1 = await memDb.cols.users.findOne({ email: "vendor1@test.com" });
    const itemInsert = await memDb.cols.menuItems.insertOne({
      vendorId: vendor1._id,
      itemName: "Approved Margherita",
      category: "Classic Pizzas",
      description: "Fresh basil and mozzarella.",
      price: 14,
      location: "NYC",
      images: ["https://i.ibb.co/example/margherita.jpg"],
      status: "approved",
      createdAt: new Date(),
    });

    // Admin cannot place customer order
    const adminOrder = await fetch(`${baseUrl}/orders`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer admin",
      },
      body: JSON.stringify({
        itemId: String(itemInsert.insertedId),
        deliveryDate: "2026-12-20",
        deliveryAddress: "123 Pizza Lane",
      }),
    });
    assert.equal(adminOrder.status, 403);

    // Customer places valid order
    const orderRes = await fetch(`${baseUrl}/orders`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer customer",
      },
      body: JSON.stringify({
        itemId: String(itemInsert.insertedId),
        deliveryDate: "2026-12-20",
        deliveryAddress: "123 Pizza Lane",
      }),
    });
    assert.equal(orderRes.status, 201);
    const { order } = await orderRes.json();

    // Duplicate active order for same item and deliveryDate must fail with 409
    const dupRes = await fetch(`${baseUrl}/orders`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer customer",
      },
      body: JSON.stringify({
        itemId: String(itemInsert.insertedId),
        deliveryDate: "2026-12-20",
        deliveryAddress: "123 Pizza Lane",
      }),
    });
    assert.equal(dupRes.status, 409);

    // Vendor accepts order
    const acceptRes = await fetch(`${baseUrl}/orders/${order._id}/decision`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer vendor1",
      },
      body: JSON.stringify({ decision: "accepted" }),
    });
    assert.equal(acceptRes.status, 200);

    // Customer cannot cancel an already accepted order
    const cancelRes = await fetch(`${baseUrl}/orders/${order._id}/cancel`, {
      method: "PATCH",
      headers: { Authorization: "Bearer customer" },
    });
    assert.equal(cancelRes.status, 400);
  });

  it("handles Stripe webhook idempotently and downgrades on subscription deletion", async () => {
    const vendor1 = await memDb.cols.users.findOne({ email: "vendor1@test.com" });

    const futurePeriodEnd = Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60;
    const mockStripeClient = {
      subscriptions: {
        async retrieve(id) {
          return {
            id,
            status: "active",
            cancel_at_period_end: false,
            current_period_end: futurePeriodEnd,
          };
        },
      },
    };

    const missingModeRes = await handleStripeEvent(
      {
        type: "checkout.session.completed",
        data: {
          object: {
            id: "cs_missing_mode",
            payment_status: "paid",
            customer: "cus_test_123",
            subscription: "sub_test_123",
            metadata: { vendorId: String(vendor1._id), plan: "premium" },
          },
        },
      },
      mockStripeClient
    );
    assert.equal(missingModeRes.handled, false);

    const paymentModeRes = await handleStripeEvent(
      {
        type: "checkout.session.completed",
        data: {
          object: {
            id: "cs_payment_mode_webhook",
            mode: "payment",
            payment_status: "paid",
            customer: "cus_test_123",
            metadata: { vendorId: String(vendor1._id), plan: "premium" },
          },
        },
      },
      mockStripeClient
    );
    assert.equal(paymentModeRes.handled, false);

    const completedEvent = {
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_test_123",
          mode: "subscription",
          payment_status: "paid",
          amount_total: 1999,
          currency: "usd",
          customer: "cus_test_123",
          subscription: "sub_test_123",
          metadata: { vendorId: String(vendor1._id), plan: "premium" },
        },
      },
    };

    const first = await handleStripeEvent(completedEvent, mockStripeClient);
    assert.equal(first.handled, true);
    assert.equal(first.duplicate, false);

    // Duplicate webhook must be ignored idempotently
    const second = await handleStripeEvent(completedEvent, mockStripeClient);
    assert.equal(second.handled, true);
    assert.equal(second.duplicate, true);
    assert.equal(memDb.cols.transactions._docs.length, 1);

    const updatedVendor = await memDb.cols.users.findOne({ _id: vendor1._id });
    assert.equal(updatedVendor.subscriptionPlan, "premium");
    assert.equal(updatedVendor.stripeCustomerId, "cus_test_123");
    assert.equal(updatedVendor.stripeSubscriptionId, "sub_test_123");
    assert.equal(updatedVendor.subscriptionStatus, "active");
    assert.equal(
      new Date(updatedVendor.subscriptionExpiresAt).getTime(),
      futurePeriodEnd * 1000
    );

    // Scheduled cancel at period end must preserve Premium until period end
    await handleStripeEvent({
      type: "customer.subscription.updated",
      data: {
        object: {
          id: "sub_test_123",
          customer: "cus_test_123",
          status: "active",
          cancel_at_period_end: true,
          current_period_end: futurePeriodEnd,
        },
      },
    });
    const cancelingVendor = await memDb.cols.users.findOne({ _id: vendor1._id });
    assert.equal(cancelingVendor.subscriptionPlan, "premium");
    assert.equal(cancelingVendor.cancelAtPeriodEnd, true);

    // Failed invoice marks past_due and logs failed transaction idempotently
    const failedEvent = {
      type: "invoice.payment_failed",
      data: {
        object: {
          id: "in_fail_1",
          subscription: "sub_test_123",
          customer: "cus_test_123",
          amount_due: 1999,
          currency: "usd",
        },
      },
    };
    await handleStripeEvent(failedEvent);
    await handleStripeEvent(failedEvent);
    const pastDueVendor = await memDb.cols.users.findOne({ _id: vendor1._id });
    assert.equal(pastDueVendor.subscriptionStatus, "past_due");
    assert.equal(memDb.cols.transactions._docs.length, 2);

    // Renewal invoice extends period end and logs paid renewal idempotently
    const nextPeriodEnd = futurePeriodEnd + 30 * 24 * 60 * 60;
    const renewalEvent = {
      type: "invoice.payment_succeeded",
      data: {
        object: {
          id: "in_renew_1",
          billing_reason: "subscription_cycle",
          subscription: "sub_test_123",
          customer: "cus_test_123",
          amount_paid: 1999,
          currency: "usd",
          lines: { data: [{ period: { end: nextPeriodEnd } }] },
        },
      },
    };
    await handleStripeEvent(renewalEvent);
    await handleStripeEvent(renewalEvent);
    const renewedVendor = await memDb.cols.users.findOne({ _id: vendor1._id });
    assert.equal(renewedVendor.subscriptionStatus, "active");
    assert.equal(
      new Date(renewedVendor.subscriptionExpiresAt).getTime(),
      nextPeriodEnd * 1000
    );
    assert.equal(memDb.cols.transactions._docs.length, 3);

    // Subscription deletion downgrades vendor back to free
    await handleStripeEvent({
      type: "customer.subscription.deleted",
      data: { object: { id: "sub_test_123" } },
    });

    const downgradedVendor = await memDb.cols.users.findOne({ _id: vendor1._id });
    assert.equal(downgradedVendor.subscriptionPlan, "free");
    assert.equal(downgradedVendor.subscriptionStatus, "canceled");
    assert.equal(downgradedVendor.stripeSubscriptionId, null);
  });

  it("blocks public/customer access to non-approved menu items while preserving owner/admin access", async () => {
    const vendor1 = await memDb.cols.users.findOne({ email: "vendor1@test.com" });
    const pendingItem = await memDb.cols.menuItems.insertOne({
      vendorId: vendor1._id,
      itemName: "Pending Secret Pizza",
      category: "Classic Pizzas",
      description: "Not approved yet.",
      price: 16,
      location: "NYC",
      images: ["https://i.ibb.co/example/pending.jpg"],
      status: "pending",
      createdAt: new Date(),
    });

    const publicRes = await fetch(`${baseUrl}/menu/${pendingItem.insertedId}`);
    assert.equal(publicRes.status, 404);

    const custRes = await fetch(`${baseUrl}/menu/${pendingItem.insertedId}`, {
      headers: { Authorization: "Bearer customer" },
    });
    assert.equal(custRes.status, 404);

    const otherVendorRes = await fetch(`${baseUrl}/menu/${pendingItem.insertedId}`, {
      headers: { Authorization: "Bearer vendor2" },
    });
    assert.equal(otherVendorRes.status, 404);

    const ownerRes = await fetch(`${baseUrl}/menu/${pendingItem.insertedId}`, {
      headers: { Authorization: "Bearer vendor1" },
    });
    assert.equal(ownerRes.status, 200);

    const adminRes = await fetch(`${baseUrl}/menu/${pendingItem.insertedId}`, {
      headers: { Authorization: "Bearer admin" },
    });
    assert.equal(adminRes.status, 200);
  });

  it("downgrades expired Premium subscriptions and enforces Free 3-item limit", async () => {
    const vendor1 = await memDb.cols.users.findOne({ email: "vendor1@test.com" });
    await memDb.cols.users.updateOne(
      { _id: vendor1._id },
      {
        $set: {
          subscriptionPlan: "premium",
          subscriptionExpiresAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
        },
      }
    );

    // Reading /users/me triggers automatic expiration downgrade
    const meRes = await fetch(`${baseUrl}/users/me`, {
      headers: { Authorization: "Bearer vendor1" },
    });
    assert.equal(meRes.status, 200);
    const meData = await meRes.json();
    assert.equal(meData.user.subscriptionPlan, "free");

    // Enforces 3-item limit after expiration
    const sampleItem = {
      itemName: "Expired Plan Pizza",
      category: "Classic Pizzas",
      description: "Testing limit after premium expiration.",
      price: 15,
      location: "NYC",
      images: ["https://i.ibb.co/example/p.jpg"],
    };
    for (let i = 1; i <= 3; i++) {
      const r = await fetch(`${baseUrl}/vendor/menu`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer vendor1",
        },
        body: JSON.stringify({ ...sampleItem, itemName: `Pizza ${i}` }),
      });
      assert.equal(r.status, 201);
    }
    const r4 = await fetch(`${baseUrl}/vendor/menu`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer vendor1",
      },
      body: JSON.stringify({ ...sampleItem, itemName: "Pizza 4" }),
    });
    assert.equal(r4.status, 403);
  });

  it("rejects past and invalid calendar delivery dates on order creation", async () => {
    const vendor1 = await memDb.cols.users.findOne({ email: "vendor1@test.com" });
    const itemInsert = await memDb.cols.menuItems.insertOne({
      vendorId: vendor1._id,
      itemName: "Approved Pizza",
      category: "Classic Pizzas",
      description: "Fresh baked pizza.",
      price: 14,
      location: "NYC",
      images: ["https://i.ibb.co/example/p.jpg"],
      status: "approved",
      createdAt: new Date(),
    });

    const pastRes = await fetch(`${baseUrl}/orders`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer customer",
      },
      body: JSON.stringify({
        itemId: String(itemInsert.insertedId),
        deliveryDate: "2020-01-01",
        deliveryAddress: "123 Pizza Lane",
      }),
    });
    assert.equal(pastRes.status, 400);

    const invalidDateRes = await fetch(`${baseUrl}/orders`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer customer",
      },
      body: JSON.stringify({
        itemId: String(itemInsert.insertedId),
        deliveryDate: "2026-02-30",
        deliveryAddress: "123 Pizza Lane",
      }),
    });
    assert.equal(invalidDateRes.status, 400);
  });

  it("prevents vendors from toggling rejected items to inactive or active", async () => {
    const vendor1 = await memDb.cols.users.findOne({ email: "vendor1@test.com" });
    const rejectedItem = await memDb.cols.menuItems.insertOne({
      vendorId: vendor1._id,
      itemName: "Rejected Pizza",
      category: "Classic Pizzas",
      description: "Rejected by admin.",
      price: 12,
      location: "NYC",
      images: ["https://i.ibb.co/example/rej.jpg"],
      status: "rejected",
      createdAt: new Date(),
    });

    const res = await fetch(`${baseUrl}/vendor/menu/${rejectedItem.insertedId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer vendor1",
      },
      body: JSON.stringify({ availability: "inactive" }),
    });
    assert.equal(res.status, 400);
  });

  it("returns HTTP 400 for Multer oversized file uploads", async () => {
    const oversizedBuffer = Buffer.alloc(5 * 1024 * 1024 + 100, 0);
    const form = new FormData();
    form.append("image", new Blob([oversizedBuffer], { type: "image/png" }), "big.png");

    const res = await fetch(`${baseUrl}/upload/image`, {
      method: "POST",
      headers: { Authorization: "Bearer vendor1" },
      body: form,
    });
    assert.equal(res.status, 400);
    const data = await res.json();
    assert.match(data.message, /too large/i);
  });

  it("enforces Free plan 3-item limit under concurrent requests", async () => {
    const sampleItem = {
      category: "Classic Pizzas",
      description: "Crispy dough with San Marzano sauce and fresh basil.",
      price: 15.5,
      location: "Brooklyn",
      images: ["https://i.ibb.co/example/pizza.jpg"],
    };

    const responses = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        fetch(`${baseUrl}/vendor/menu`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer vendor1",
          },
          body: JSON.stringify({ ...sampleItem, itemName: `Concurrent Pizza ${i}` }),
        })
      )
    );

    const statuses = responses.map((r) => r.status).sort();
    assert.deepEqual(statuses, [201, 201, 201, 403, 403]);
  });

  it("prevents duplicate active orders under concurrent requests", async () => {
    const vendor1 = await memDb.cols.users.findOne({ email: "vendor1@test.com" });
    const itemInsert = await memDb.cols.menuItems.insertOne({
      vendorId: vendor1._id,
      itemName: "Concurrent Margherita",
      category: "Classic Pizzas",
      description: "Fresh basil and mozzarella.",
      price: 14,
      location: "NYC",
      images: ["https://i.ibb.co/example/margherita.jpg"],
      status: "approved",
      createdAt: new Date(),
    });

    const responses = await Promise.all(
      Array.from({ length: 3 }, () =>
        fetch(`${baseUrl}/orders`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer customer",
          },
          body: JSON.stringify({
            itemId: String(itemInsert.insertedId),
            deliveryDate: "2026-12-25",
            deliveryAddress: "123 Pizza Lane",
          }),
        })
      )
    );

    const statuses = responses.map((r) => r.status).sort();
    assert.deepEqual(statuses, [201, 409, 409]);
  });

  it("verifies subscription checkout sessions securely and rejects payment/unpaid/unauthorized sessions", async () => {
    const vendor1 = await memDb.cols.users.findOne({ email: "vendor1@test.com" });
    const vendor2 = await memDb.cols.users.findOne({ email: "vendor2@test.com" });
    const futurePeriodEnd = Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60;

    const mockSessions = {
      cs_sub_valid: {
        id: "cs_sub_valid",
        mode: "subscription",
        status: "complete",
        payment_status: "paid",
        customer: "cus_vendor1",
        subscription: "sub_vendor1_valid",
        amount_total: 1999,
        currency: "usd",
        metadata: { vendorId: String(vendor1._id), plan: "premium" },
      },
      cs_payment_mode: {
        id: "cs_payment_mode",
        mode: "payment",
        status: "complete",
        payment_status: "paid",
        customer: "cus_vendor2",
        subscription: null,
        amount_total: 1999,
        currency: "usd",
        metadata: { vendorId: String(vendor2._id), plan: "premium" },
      },
      cs_unpaid: {
        id: "cs_unpaid",
        mode: "subscription",
        status: "open",
        payment_status: "unpaid",
        customer: "cus_vendor2",
        subscription: "sub_vendor2_unpaid",
        amount_total: 1999,
        currency: "usd",
        metadata: { vendorId: String(vendor2._id), plan: "premium" },
      },
      cs_wrong_plan: {
        id: "cs_wrong_plan",
        mode: "subscription",
        status: "complete",
        payment_status: "paid",
        customer: "cus_vendor2",
        subscription: "sub_vendor2_wrong_plan",
        amount_total: 1999,
        currency: "usd",
        metadata: { vendorId: String(vendor2._id) },
      },
    };

    setTestStripeClient({
      checkout: {
        sessions: {
          retrieve: async (id) => mockSessions[id],
        },
      },
      subscriptions: {
        retrieve: async (id) => ({
          id,
          status: "active",
          current_period_end: futurePeriodEnd,
          cancel_at_period_end: false,
        }),
      },
    });

    const prevPriceId = env.stripePriceId;
    try {
      // 0. Checkout refuses to fall back to payment mode when STRIPE_PRICE_ID is missing
      env.stripePriceId = "";
      const checkoutRes = await fetch(`${baseUrl}/subscriptions/checkout`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer vendor2",
        },
      });
      assert.equal(checkoutRes.status, 503);
      env.stripePriceId = prevPriceId;

      // 1. Payment mode is rejected
      const paymentRes = await fetch(`${baseUrl}/subscriptions/verify-session`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer vendor2",
        },
        body: JSON.stringify({ sessionId: "cs_payment_mode" }),
      });
      assert.equal(paymentRes.status, 400);

      // 1b. Missing/invalid plan metadata is rejected
      const wrongPlanRes = await fetch(`${baseUrl}/subscriptions/verify-session`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer vendor2",
        },
        body: JSON.stringify({ sessionId: "cs_wrong_plan" }),
      });
      assert.equal(wrongPlanRes.status, 400);

      // 2. Unpaid / incomplete session is rejected
      const unpaidRes = await fetch(`${baseUrl}/subscriptions/verify-session`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer vendor2",
        },
        body: JSON.stringify({ sessionId: "cs_unpaid" }),
      });
      assert.equal(unpaidRes.status, 400);

      // 3. Wrong vendor ownership is rejected
      const wrongOwnerRes = await fetch(`${baseUrl}/subscriptions/verify-session`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer vendor2",
        },
        body: JSON.stringify({ sessionId: "cs_sub_valid" }),
      });
      assert.equal(wrongOwnerRes.status, 403);

      // 4. Valid subscription mode activates Premium for the owning vendor
      const validRes = await fetch(`${baseUrl}/subscriptions/verify-session`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer vendor1",
        },
        body: JSON.stringify({ sessionId: "cs_sub_valid" }),
      });
      assert.equal(validRes.status, 200);
      const validData = await validRes.json();
      assert.equal(validData.subscriptionPlan, "premium");
      assert.equal(validData.subscriptionStatus, "active");

      // 5. Repeated verification is idempotent and does not duplicate transactions
      const repeatRes = await fetch(`${baseUrl}/subscriptions/verify-session`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer vendor1",
        },
        body: JSON.stringify({ sessionId: "cs_sub_valid" }),
      });
      assert.equal(repeatRes.status, 200);

      const txCount = await memDb.cols.transactions.countDocuments({
        stripeSessionId: "cs_sub_valid",
      });
      assert.equal(txCount, 1);

      const vendor2After = await memDb.cols.users.findOne({ _id: vendor2._id });
      assert.equal(vendor2After.subscriptionPlan, "free");
    } finally {
      env.stripePriceId = prevPriceId;
      setTestStripeClient(null);
    }
  });
});
