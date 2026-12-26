import { describe, expect, test } from "bun:test";

import { isDrawerCashPayment } from "./cash-methods";
import { isCardMethod } from "./card-settlements";
import { receiptAccount, RECEIPTS_ACCOUNT } from "./payment-ledger";

describe("drawer cash methods", () => {
  test("Cash and Hotel Pay Cash go into the drawer", () => {
    for (const method of ["Cash", " cash ", "Hotel Pay Cash", "HOTEL PAY CASH"]) {
      expect(isDrawerCashPayment(method)).toBe(true);
      expect(receiptAccount(method)).toBe("Cash");
      expect(isCardMethod(method)).toBe(false);
    }
  });

  test("a method that only contains the word is not drawer cash", () => {
    for (const method of ["Cash App", "Hotel Pay Credit", "Credit", "OYO Pay", ""]) {
      expect(isDrawerCashPayment(method)).toBe(false);
      expect(receiptAccount(method)).toBe(RECEIPTS_ACCOUNT);
    }
  });
});
