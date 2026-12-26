import { describe, expect, test } from "bun:test";

import { shiftDayOffsets } from "./shift-times";

describe("shift times", () => {
  test("a day shift stays on its work date", () => {
    expect(shiftDayOffsets({ clockIn: "08:00", clockOut: "16:30", breakStart: "12:00", breakEnd: "12:30" })).toEqual({ clockOut: 0, breakStart: 0, breakEnd: 0 });
  });

  test("a night shift ends the next morning", () => {
    expect(shiftDayOffsets({ clockIn: "23:00", clockOut: "07:00" })).toEqual({ clockOut: 1, breakStart: 0, breakEnd: 0 });
    expect(shiftDayOffsets({ clockIn: "23:00", clockOut: "07:00", breakStart: "02:00", breakEnd: "02:30" })).toEqual({ clockOut: 1, breakStart: 1, breakEnd: 1 });
  });

  test("a break across midnight", () => {
    expect(shiftDayOffsets({ clockIn: "22:00", clockOut: "06:00", breakStart: "23:50", breakEnd: "00:20" })).toEqual({ clockOut: 1, breakStart: 0, breakEnd: 1 });
  });

  test("an open shift (no clock-out yet)", () => {
    expect(shiftDayOffsets({ clockIn: "23:00" })).toEqual({ clockOut: 0, breakStart: 0, breakEnd: 0 });
  });

  test("times that do not fit are refused", () => {
    expect(shiftDayOffsets({ clockIn: "09:00", clockOut: "09:00" })).toHaveProperty("error");
    expect(shiftDayOffsets({ clockIn: "08:00", clockOut: "16:00", breakStart: "15:30", breakEnd: "16:30" })).toHaveProperty("error");
    expect(shiftDayOffsets({ clockIn: "08:00", breakStart: "12:00", breakEnd: "11:00" })).toHaveProperty("error");
    expect(shiftDayOffsets({ clockIn: "08:00", breakStart: "12:00" })).toHaveProperty("error");
  });
});
