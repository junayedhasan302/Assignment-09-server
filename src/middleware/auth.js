import { createRemoteJWKSet, jwtVerify } from "jose";
import { env } from "../config/env.js";
import { getCollections } from "../config/db.js";
import { isVendorPremiumActive } from "../utils/subscription.js";

let jwks = null;

function getJWKS() {
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(`${env.betterAuthUrl}/api/auth/jwks`));
  }
  return jwks;
}

/**
 * Default JWT verifier using Better Auth's JWKS endpoint.
 * Can be overridden in tests via setJwtVerifier().
 */
let customJwtVerifier = null;

export function setJwtVerifier(verifierFn) {
  customJwtVerifier = verifierFn;
}

async function defaultVerifyToken(token) {
  const { payload } = await jwtVerify(token, getJWKS(), {
    issuer: env.jwtIssuer,
    audience: env.jwtAudience,
  });
  return payload;
}

/**
 * Verifies the Bearer JWT in the Authorization header.
 * Returns 401 if missing, invalid, or expired.
 */
export async function verifyJwt(req, res, next) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "Authentication required. Missing Bearer token.",
      });
    }

    const token = authHeader.slice(7).trim();
    if (!token) {
      return res.status(401).json({
        success: false,
        message: "Authentication required. Empty token.",
      });
    }

    const verifier = customJwtVerifier || defaultVerifyToken;
    const payload = await verifier(token);

    if (!payload || !payload.sub) {
      return res.status(401).json({
        success: false,
        message: "Invalid token payload.",
      });
    }

    req.auth = {
      authUserId: String(payload.sub),
      email: payload.email ? String(payload.email).toLowerCase() : null,
      name: payload.name ? String(payload.name) : null,
      image: payload.image ? String(payload.image) : null,
    };

    return next();
  } catch (error) {
    return res.status(401).json({
      success: false,
      message: "Invalid or expired authentication token.",
    });
  }
}

/**
 * Loads the authoritative business user document from MongoDB `users` collection.
 * Rejects blocked users with 403.
 */
export async function loadCurrentUser(req, res, next) {
  try {
    const { users } = getCollections();
    const query = req.auth.email
      ? { $or: [{ authUserId: req.auth.authUserId }, { email: req.auth.email }] }
      : { authUserId: req.auth.authUserId };

    const user = await users.findOne(query);
    if (!user) {
      return res.status(401).json({
        success: false,
        message: "User profile not found. Please complete sign-in sync.",
      });
    }

    if (user.isBlocked) {
      return res.status(403).json({
        success: false,
        message: "Your account has been blocked by an administrator.",
      });
    }

    // Automatically downgrade expired Premium subscriptions on read
    if (user.subscriptionPlan === "premium" && !isVendorPremiumActive(user)) {
      await users.updateOne(
        { _id: user._id },
        {
          $set: {
            subscriptionPlan: "free",
            subscriptionStatus: "expired",
            cancelAtPeriodEnd: false,
            subscriptionExpiresAt: null,
            updatedAt: new Date(),
          },
        }
      );
      user.subscriptionPlan = "free";
      user.subscriptionStatus = "expired";
      user.cancelAtPeriodEnd = false;
      user.subscriptionExpiresAt = null;
    }

    req.user = user;
    return next();
  } catch (error) {
    return next(error);
  }
}

/**
 * Optional authentication middleware for public routes that grant extra visibility
 * to authenticated owners/admins (e.g. GET /api/menu/:id).
 */
export async function optionalAuth(req, _res, next) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      req.user = null;
      return next();
    }
    const token = authHeader.slice(7).trim();
    if (!token) {
      req.user = null;
      return next();
    }

    const verifier = customJwtVerifier || defaultVerifyToken;
    const payload = await verifier(token);
    if (!payload || !payload.sub) {
      req.user = null;
      return next();
    }

    const { users } = getCollections();
    const email = payload.email ? String(payload.email).toLowerCase() : null;
    const authUserId = String(payload.sub);
    const query = email
      ? { $or: [{ authUserId }, { email }] }
      : { authUserId };
    const user = await users.findOne(query);

    req.user = user && !user.isBlocked ? user : null;
    return next();
  } catch {
    req.user = null;
    return next();
  }
}

/**
 * Role-based authorization middleware.
 * Must be used after verifyJwt and loadCurrentUser.
 */
export function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: "Forbidden. You do not have permission to perform this action.",
      });
    }

    return next();
  };
}
