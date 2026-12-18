export type EmailDeliveryOptions = {
  /** A verified provider sender, such as "InnSeva <receipts@example.com>". */
  from?: string;
};

export function guestEmailFrom(env: Record<string, string | undefined> = process.env) {
  return env.GUEST_EMAIL_FROM?.trim() || env.LOYALTY_EMAIL_FROM?.trim() || "";
}

/** Deliver a plain-text transactional email through the configured provider. */
export async function sendEmail(to: string, subject: string, message: string, options: EmailDeliveryOptions = {}) {
  const key = process.env.RESEND_API_KEY?.trim();
  const from = options.from?.trim() || process.env.LOYALTY_EMAIL_FROM?.trim();
  if (!key || !from) throw new Error("Email provider is not configured.");

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from, to: [to], subject, text: message }),
  });
  if (!response.ok) throw new Error(`Email provider returned ${response.status}.`);
  return response.json().catch(() => ({})) as Promise<{ id?: string }>;
}
