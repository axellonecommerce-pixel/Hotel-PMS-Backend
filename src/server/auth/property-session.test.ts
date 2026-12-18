import { describe, expect, test } from "bun:test";

import { isMutationMethod, subscriptionExpiredResponse, SubscriptionExpiredError } from "./subscription-lock";

describe("expired motel subscription access", () => {
  test("treats every write method as a mutation while reads stay available", () => {
    expect(["POST", "PUT", "PATCH", "DELETE"].every(isMutationMethod)).toBe(true);
    expect(isMutationMethod("GET")).toBe(false);
    expect(isMutationMethod("HEAD")).toBe(false);
  });

  test("returns a stable payment-required response for the interface", async () => {
    const response = subscriptionExpiredResponse(new SubscriptionExpiredError("2026-12-17"));
    expect(response.status).toBe(402);
    expect(await response.json()).toMatchObject({ code: "subscription_expired", expiresOn: "2026-12-17" });
  });
});
