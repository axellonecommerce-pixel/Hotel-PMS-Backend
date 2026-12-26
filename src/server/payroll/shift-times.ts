/**
 * A shift is entered as times of day ("23:00", "07:00") on its work date. A
 * time earlier than clock-in is the next morning, so a night shift from 11 PM
 * to 7 AM is one shift of 8 hours that belongs to the day it started.
 */
export type ShiftTimes = { clockIn: string; clockOut?: string; breakStart?: string; breakEnd?: string };

/** How many days after the work date each time falls (0 or 1). */
export type ShiftDayOffsets = { clockOut: number; breakStart: number; breakEnd: number };

const minutes = (time: string) => {
  const [hours, mins] = time.split(":").map(Number);
  return hours * 60 + mins;
};

/** Checks the times and says which ones are on the next day; an error message when they do not fit. */
export function shiftDayOffsets(times: ShiftTimes): ShiftDayOffsets | { error: string } {
  const start = minutes(times.clockIn);
  // Minutes from midnight of the work date: before clock-in means tomorrow.
  const at = (time: string) => minutes(time) < start ? minutes(time) + 1_440 : minutes(time);
  const end = times.clockOut ? at(times.clockOut) : undefined;
  if (end !== undefined && end === start) return { error: "Clock-out cannot be the same time as clock-in." };
  if (Boolean(times.breakStart) !== Boolean(times.breakEnd)) return { error: "Enter both the break start and the break end." };
  if (times.breakStart && times.breakEnd) {
    const breakStart = at(times.breakStart);
    let breakEnd = at(times.breakEnd);
    // A break across midnight (11:50 PM to 12:20 AM) ends the next day.
    if (breakEnd <= breakStart) breakEnd += 1_440;
    // Longer than 12 hours is a typo (end before start), not a break.
    if (breakEnd - breakStart > 720) return { error: "Break end must be later than break start." };
    if (end !== undefined && breakEnd > end) return { error: "The break must end before clock-out." };
    return { clockOut: end !== undefined && end >= 1_440 ? 1 : 0, breakStart: breakStart >= 1_440 ? 1 : 0, breakEnd: breakEnd >= 2_880 ? 2 : breakEnd >= 1_440 ? 1 : 0 };
  }
  return { clockOut: end !== undefined && end >= 1_440 ? 1 : 0, breakStart: 0, breakEnd: 0 };
}
