type ExpenseCategoryGroup = { name?: unknown; subcategories?: unknown; active?: unknown };

export const DEFAULT_EXPENSE_CATEGORIES = [
  "Advertising", "Advertising › Online Ads", "Advertising › Signs & Print", "Advertising › Website",
  "Car and Truck", "Car and Truck › Fuel", "Car and Truck › Vehicle Repairs", "Car and Truck › Parking & Tolls",
  "Commissions and Fees", "Commissions and Fees › Credit Card Processing Fees", "Commissions and Fees › Bank Fees", "Commissions and Fees › OTA Commission (paid separately)",
  "Contract Labor", "Contract Labor › Housekeeping Contractors", "Contract Labor › Maintenance Contractors", "Contract Labor › Front Desk Contractors",
  "Depreciation", "Employee Benefits", "Employee Benefits › Health Insurance", "Employee Benefits › Other Benefits",
  "Insurance", "Insurance › Property Insurance", "Insurance › Liability Insurance", "Insurance › Workers Compensation",
  "Mortgage Interest", "Other Interest", "Other Interest › Loan Interest", "Other Interest › Credit Card Interest",
  "Legal and Professional", "Legal and Professional › Accounting / CA", "Legal and Professional › Legal", "Legal and Professional › Consulting",
  "Office Expense", "Office Expense › Office Supplies", "Office Expense › Software & PMS", "Office Expense › Postage & Printing", "Pension Plans",
  "Equipment Rent", "Equipment Rent › Equipment Lease", "Equipment Rent › Machine Rental", "Property Rent", "Property Rent › Land / Building Lease",
  "Repairs and Maintenance", "Repairs and Maintenance › Plumbing", "Repairs and Maintenance › Electrical", "Repairs and Maintenance › HVAC", "Repairs and Maintenance › Pool", "Repairs and Maintenance › Appliances", "Repairs and Maintenance › General Repairs",
  "Supplies", "Supplies › Housekeeping Supplies", "Supplies › Guest Amenities", "Supplies › Linens & Towels", "Supplies › Cleaning Chemicals", "Supplies › Laundry Supplies", "Supplies › Breakfast Supplies",
  "Taxes and Licenses", "Taxes and Licenses › Property Tax", "Taxes and Licenses › Business License", "Taxes and Licenses › Employer Payroll Taxes", "Taxes and Licenses › Permits",
  "Travel", "Meals", "Utilities", "Utilities › Electricity", "Utilities › Gas", "Utilities › Water & Sewer", "Utilities › Trash", "Utilities › Internet & Cable TV", "Utilities › Phone",
  "Wages", "Wages › Front Desk", "Wages › Housekeeping", "Wages › Maintenance", "Wages › Manager",
  "Vending & Resale Stock", "Vending & Resale Stock › Vending Machine Stock", "Vending & Resale Stock › Snacks & Drinks for Sale",
  "Other Expenses", "Other Expenses › Franchise Fees", "Other Expenses › Pest Control", "Other Expenses › Security", "Other Expenses › Uniforms", "Other Expenses › Dues & Subscriptions", "Other Expenses › Miscellaneous",
];

export function configuredExpenseCategories(value: unknown) {
  const groups = (value as { expenseCategoryGroups?: unknown } | null)?.expenseCategoryGroups;
  if (!Array.isArray(groups) || groups.length === 0) return DEFAULT_EXPENSE_CATEGORIES;
  const categories = (groups as ExpenseCategoryGroup[]).flatMap((group) => {
    if (group.active === false || typeof group.name !== "string" || !group.name.trim()) return [];
    const name = group.name.trim();
    const children = Array.isArray(group.subcategories)
      ? group.subcategories.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map((item) => `${name} › ${item.trim()}`)
      : [];
    return [name, ...children];
  });
  return categories.length ? categories : DEFAULT_EXPENSE_CATEGORIES;
}
