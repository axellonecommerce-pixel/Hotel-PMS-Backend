import { afterEach, describe, expect, test } from "bun:test";

import { guestEmailFrom, sendEmail } from "./delivery";

const originalFetch = globalThis.fetch;
const originalKey = process.env.RESEND_API_KEY;
const originalLoyaltyFrom = process.env.LOYALTY_EMAIL_FROM;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalKey === undefined) delete process.env.RESEND_API_KEY;
  else process.env.RESEND_API_KEY = originalKey;
  if (originalLoyaltyFrom === undefined) delete process.env.LOYALTY_EMAIL_FROM;
  else process.env.LOYALTY_EMAIL_FROM = originalLoyaltyFrom;
});

describe("email delivery", () => {
  test("uses the guest sender before the loyalty fallback", () => {
    expect(guestEmailFrom({ GUEST_EMAIL_FROM: "guest@example.com", LOYALTY_EMAIL_FROM: "loyalty@example.com" })).toBe("guest@example.com");
    expect(guestEmailFrom({ LOYALTY_EMAIL_FROM: "loyalty@example.com" })).toBe("loyalty@example.com");
  });

  test("delivers through Resend with the selected sender", async () => {
    process.env.RESEND_API_KEY = "test-key";
    process.env.LOYALTY_EMAIL_FROM = "loyalty@example.com";
    let request: Request | undefined;
    globalThis.fetch = (async (input, init) => {
      request = new Request(input, init);
      return Response.json({ id: "email_123" });
    }) as typeof fetch;

    await expect(sendEmail("guest@example.com", "Your receipt", "Receipt body", { from: "receipts@example.com" })).resolves.toEqual({ id: "email_123" });
    expect(request?.url).toBe("https://api.resend.com/emails");
    expect(request?.headers.get("authorization")).toBe("Bearer test-key");
    expect(await request?.json()).toEqual({ from: "receipts@example.com", to: ["guest@example.com"], subject: "Your receipt", text: "Receipt body" });
  });

  test("fails clearly when delivery is not configured", async () => {
    delete process.env.RESEND_API_KEY;
    delete process.env.LOYALTY_EMAIL_FROM;
    await expect(sendEmail("guest@example.com", "Subject", "Body")).rejects.toThrow("Email provider is not configured.");
  });
});
