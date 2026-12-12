# P For Pizza (PFP) — Express.js Backend Server

Production-ready REST API for **P For Pizza (PFP)**, built with Node.js, Express.js, MongoDB Native Driver, `jose` JWT verification (paired with Better Auth JWKS), Stripe Checkout & Webhooks, and ImgBB image hosting.

## Tech Stack & Packages
- **Runtime:** Node.js (ESM)
- **Framework:** Express.js (`express`)
- **Database:** MongoDB Native Driver (`mongodb`)
- **Security:** `helmet`, `cors`, `jose`, `zod`
- **Payments:** `stripe`
- **File Uploads:** `multer` + ImgBB API

## Installation & Local Development
```bash
npm install
cp .env.example .env
# Fill in your MongoDB URI, Stripe test keys, ImgBB API key, and Better Auth URL
npm run dev
```

## Environment Variables (`server/.env.example`)
- `PORT` — API port (default `5000`)
- `NODE_ENV` — `development` or `production`
- `MONGODB_URI` — MongoDB connection string
- `MONGODB_DB_NAME` — Database name (`pizzahub`)
- `FRONTEND_URL` — Client URL for Stripe redirects
- `CORS_ORIGINS` — Comma-separated allowed origins
- `BETTER_AUTH_URL` — Better Auth base URL (used for JWKS at `/api/auth/jwks`)
- `JWT_ISSUER` — Expected JWT issuer
- `JWT_AUDIENCE` — Expected JWT audience
- `STRIPE_SECRET_KEY` — Stripe test/live secret key
- `STRIPE_WEBHOOK_SECRET` — Stripe webhook signing secret
- `STRIPE_PRICE_ID` — Optional Stripe recurring price ID
- `PREMIUM_PLAN_AMOUNT` / `PREMIUM_PLAN_CURRENCY` — Fallback price config
- `IMGBB_API_KEY` — ImgBB API key
- `ADMIN_NAME`, `ADMIN_EMAIL`, `ADMIN_PASSWORD` — Used only by `npm run seed:admin`

## Authentication, JWT & Role-Based Middleware
1. `verifyJwt` (`src/middleware/auth.js`): Extracts `Authorization: Bearer <token>`, verifies signature, issuer, audience, and expiration against Better Auth's JWKS endpoint via `jose`. Returns `401` if invalid/missing.
2. `loadCurrentUser`: Loads the authoritative user record from MongoDB `users` collection and blocks (`403`) if `isBlocked === true`.
3. `requireRole(...roles)`: Enforces `'customer' | 'vendor' | 'admin'` permissions (`403` on mismatch).

## Admin Provisioning
Public registration cannot create `admin` accounts. To provision an admin:
1. Ensure MongoDB and the Next.js client are running.
2. Set `ADMIN_EMAIL`, `ADMIN_PASSWORD`, and `ADMIN_NAME` in `server/.env`.
3. Run:
```bash
npm run seed:admin
```

## Stripe Checkout & Webhook Workflow
1. Authenticated vendor calls `POST /api/subscriptions/checkout`.
2. Server creates a Stripe Checkout Session with `metadata.vendorId`.
3. Stripe sends events to `POST /api/webhooks/stripe` (mounted with `express.raw` before `express.json`).
4. Server verifies `stripe-signature` via `stripe.webhooks.constructEvent`.
5. `checkout.session.completed` checks `transactions.stripeSessionId` for idempotency, records the transaction, and activates `subscriptionPlan: "premium"` only when `payment_status === "paid"`.
6. `customer.subscription.deleted` downgrades the vendor back to `"free"`.

## Testing
```bash
npm test
```
Runs `node --test tests/**/*.test.js` covering JWT auth, blocked users, role authorization, Free plan 3-item limits, vendor ownership, order duplicate prevention, and Stripe webhook idempotency.
