export const PIZZA_CATEGORIES = [
  "Classic Pizzas",
  "Vegetarian Pizzas",
  "Meat Lovers",
  "Specialty / Gourmet Pizzas",
  "Sides & Appetizers",
  "Beverages & Desserts",
];

export const FREE_PLAN_ACTIVE_ITEM_LIMIT = 3;

export function isVendorPremiumActive(user) {
  if (!user || user.subscriptionPlan !== "premium") return false;
  if (user.subscriptionExpiresAt) {
    return new Date(user.subscriptionExpiresAt).getTime() > Date.now();
  }
  return true;
}

export function getEffectiveSubscriptionPlan(user) {
  return isVendorPremiumActive(user) ? "premium" : "free";
}
