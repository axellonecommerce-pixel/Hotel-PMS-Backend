import { expect, test } from "bun:test";

import { occupiedUntilSql } from "@/server/reservations/occupied-until";

test("occupiedUntilSql only accepts plain SQL aliases", () => {
  expect(occupiedUntilSql("rs")).toContain("rs.departure_date");
  expect(() => occupiedUntilSql("rs; drop table x")).toThrow();
});
