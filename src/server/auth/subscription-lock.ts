export class SubscriptionExpiredError extends Error {
  constructor(public expiresOn: string | null) {
    super(expiresOn
      ? `This motel's InnSeva subscription expired on ${expiresOn}. Existing records remain available, but creating, editing, and deleting are locked until the Platform Admin extends the subscription.`
      : "This motel's InnSeva subscription has expired. Existing records remain available, but creating, editing, and deleting are locked until the Platform Admin extends the subscription.");
  }
}

export const isMutationMethod = (method: string) => ["POST", "PUT", "PATCH", "DELETE"].includes(method.toUpperCase());

export function subscriptionExpiredResponse(error: SubscriptionExpiredError) {
  return Response.json({ error: error.message, code: "subscription_expired", expiresOn: error.expiresOn }, { status: 402 });
}
