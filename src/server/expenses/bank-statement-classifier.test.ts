import { describe, expect, test } from "bun:test";

import { classifyStatementTransaction, merchantKey } from "./bank-statement-classifier";

const categories = ["Utilities › Electricity", "Commissions and Fees › Bank Fees", "Supplies", "Other Expenses › Miscellaneous"];
const transaction = (description: string, direction: "debit" | "credit" = "debit") => ({ date: "2026-12-01", description, amountCents: 1000, direction, raw: {} });

describe("bank transaction classification", () => {
  test("uses saved rules before keyword suggestions", () => {
    const key = merchantKey("ACH ECOLAB 123456");
    const result = classifyStatementTransaction({ transaction: transaction("ACH ECOLAB 123456"), categories, savedRules: new Map([[key, "Supplies"]]), historicalCategories: new Map() });
    expect(result).toMatchObject({ category: "Supplies", confidence: "high", status: "ready" });
  });

  test("recognizes utilities and blocks credits and transfers", () => {
    expect(classifyStatementTransaction({ transaction: transaction("Southern California Edison"), categories, savedRules: new Map(), historicalCategories: new Map() })).toMatchObject({ category: "Utilities › Electricity", confidence: "medium" });
    expect(classifyStatementTransaction({ transaction: transaction("Guest refund", "credit"), categories, savedRules: new Map(), historicalCategories: new Map() })).toMatchObject({ status: "excluded", confidence: "blocked" });
    expect(classifyStatementTransaction({ transaction: transaction("Online transfer to savings"), categories, savedRules: new Map(), historicalCategories: new Map() })).toMatchObject({ status: "excluded", confidence: "blocked" });
  });
});
