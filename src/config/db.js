import { MongoClient } from "mongodb";
import { env } from "./env.js";

let client = null;
let db = null;
let connectPromise = null;

/**
 * Connect to MongoDB and ensure required indexes exist on the 4 business collections.
 * Deduplicates concurrent cold-start calls via a cached connectPromise.
 */
export async function connectDB() {
  if (db) return db;

  if (!connectPromise) {
    connectPromise = (async () => {
      try {
        const mongoClient = new MongoClient(env.mongodbUri);
        await mongoClient.connect();
        const database = mongoClient.db(env.mongodbDbName);
        await ensureIndexes(database);
        client = mongoClient;
        db = database;
        return database;
      } catch (error) {
        connectPromise = null;
        throw error;
      }
    })();
  }

  return connectPromise;
}

export function getDB() {
  if (!db) {
    throw new Error("Database not initialized. Call connectDB() first.");
  }
  return db;
}

export function setTestDB(testDb) {
  db = testDb;
}

export function getCollections(database = getDB()) {
  return {
    users: database.collection("users"),
    menuItems: database.collection("menuItems"),
    orders: database.collection("orders"),
    transactions: database.collection("transactions"),
  };
}

export async function ensureIndexes(database) {
  const { users, menuItems, orders, transactions } = getCollections(database);

  await Promise.all([
    users.createIndex({ email: 1 }, { unique: true }),
    users.createIndex({ authUserId: 1 }, { unique: true, sparse: true }),
    users.createIndex({ role: 1 }),
    users.createIndex({ stripeCustomerId: 1 }, { sparse: true }),
    users.createIndex({ stripeSubscriptionId: 1 }, { sparse: true }),

    menuItems.createIndex({ vendorId: 1, status: 1 }),
    menuItems.createIndex(
      { vendorId: 1, freeSlot: 1 },
      {
        unique: true,
        partialFilterExpression: {
          freeSlot: { $type: "number" },
          status: { $in: ["pending", "approved"] },
        },
      }
    ),
    menuItems.createIndex({ status: 1, category: 1, location: 1 }),
    menuItems.createIndex({ price: 1 }),

    orders.createIndex({ customerId: 1, createdAt: -1 }),
    orders.createIndex({ vendorId: 1, status: 1 }),
    orders.createIndex({ customerId: 1, itemId: 1, deliveryDate: 1, status: 1 }),
    orders.createIndex(
      { customerId: 1, itemId: 1, deliveryDate: 1 },
      {
        unique: true,
        partialFilterExpression: { status: { $in: ["pending", "accepted"] } },
      }
    ),

    transactions.createIndex({ stripeSessionId: 1 }, { unique: true }),
    transactions.createIndex({ vendorId: 1, createdAt: -1 }),
  ]);
}

export async function closeDB() {
  connectPromise = null;
  if (client) {
    await client.close();
    client = null;
    db = null;
  }
}
