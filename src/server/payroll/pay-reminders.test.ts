import { describe, expect, it } from "bun:test";

import { manualPayReminder } from "./pay-reminders";

describe("manual pay reminder", () => {
  const base = { name: "Keyle", today: "2026-12-26", since: "2026-12-06", minutes: 1470, earnedCents: 36750, givenCents: 0, toPayCents: 36750, openShifts: 0 };

  it("waits until hours have gone a week unpaid", () => {
    expect(manualPayReminder({ ...base, since: "2026-12-20" })).toBeNull();
    expect(manualPayReminder({ ...base, since: undefined })).toBeNull();
    expect(manualPayReminder({ ...base, earnedCents: 0 })).toBeNull();
    expect(manualPayReminder({ ...base, since: "2026-12-19" })?.title).toBe("Pay Keyle: 24h 30m not paid yet");
  });

  it("says what money given early takes off, and open shifts", () => {
    const reminder = manualPayReminder({ ...base, givenCents: 5000, toPayCents: 31750, openShifts: 1 });
    expect(reminder?.message).toBe("Worked since 2026-12-06, earned $367.50. $50.00 given early comes off, so $317.50 is left to pay. 1 shift has no clock-out yet. Open Payroll and press Settle up.");
  });
});
