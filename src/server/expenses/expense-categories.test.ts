import { describe, expect, test } from "bun:test";

import { configuredExpenseCategories, DEFAULT_EXPENSE_CATEGORIES } from "./expense-categories";

describe("statement expense categories", () => {
  test("offers the same detailed hotel defaults when settings are absent", () => {
    expect(DEFAULT_EXPENSE_CATEGORIES).toContain("Repairs and Maintenance › Plumbing");
    expect(DEFAULT_EXPENSE_CATEGORIES).toContain("Supplies › Guest Amenities");
    expect(configuredExpenseCategories(null)).toEqual(DEFAULT_EXPENSE_CATEGORIES);
  });

  test("uses active property categories and their subcategories", () => {
    expect(configuredExpenseCategories({ expenseCategoryGroups: [
      { name: "Custom", subcategories: ["One", "Two"] },
      { name: "Hidden", subcategories: [], active: false },
    ] })).toEqual(["Custom", "Custom › One", "Custom › Two"]);
  });
});
