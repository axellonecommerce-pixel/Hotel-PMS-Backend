import type { ParsedStatementTransaction } from "./bank-statement-parser";

export type CategorySuggestion = {
  merchantKey: string;
  vendor: string;
  category: string | null;
  confidence: "high" | "medium" | "low" | "blocked";
  status: "ready" | "review" | "excluded";
  reason: string;
};

const NOISE = new Set(["pos", "purchase", "debit", "card", "visa", "checkcard", "ach", "payment", "online", "recurring", "withdrawal", "web", "pmt"]);

export function merchantKey(description: string) {
  return description.toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/\b(?:ref|trace|txn|transaction|auth|confirmation)\s*[#:.-]*\s*[a-z0-9-]+/gi, " ")
    .replace(/\b\d{4,}\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ").filter((word) => word && !NOISE.has(word)).slice(0, 6).join(" ").trim();
}

export function vendorName(description: string) {
  const compact = description
    .replace(/\b(?:POS|PURCHASE|DEBIT CARD|CHECKCARD|ACH|ONLINE|RECURRING|WITHDRAWAL)\b/gi, " ")
    .replace(/\b(?:REF|TRACE|TXN|AUTH)\s*[#:.-]*\s*[A-Z0-9-]+/gi, " ")
    .replace(/\b\d{4,}\b/g, " ")
    .replace(/[*#|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
  return compact ? compact.toLowerCase().replace(/\b[a-z]/g, (letter) => letter.toUpperCase()) : "Unknown merchant";
}

function categoryFrom(options: string[], wanted: string[]) {
  for (const search of wanted) {
    const exact = options.find((option) => option.toLowerCase() === search.toLowerCase());
    if (exact) return exact;
  }
  for (const search of wanted) {
    const words = search.toLowerCase().split(/\s+›\s+|\s+/).filter((word) => word.length > 2);
    const found = options.find((option) => words.every((word) => option.toLowerCase().includes(word)));
    if (found) return found;
  }
  return null;
}

const KEYWORD_RULES: Array<{ pattern: RegExp; categories: string[]; reason: string }> = [
  { pattern: /electric|edison|pge|pg&e|power company/, categories: ["Utilities › Electricity", "Utilities"], reason: "Electric utility merchant" },
  { pattern: /water district|water utility|sewer/, categories: ["Utilities › Water & Sewer", "Utilities"], reason: "Water or sewer utility merchant" },
  { pattern: /waste management|republic services|trash|garbage/, categories: ["Utilities › Trash", "Utilities"], reason: "Waste collection merchant" },
  { pattern: /comcast|xfinity|spectrum|internet|cable|broadband/, categories: ["Utilities › Internet & Cable TV", "Utilities"], reason: "Internet or cable provider" },
  { pattern: /at&t|verizon|t-mobile|telephone|phone service/, categories: ["Utilities › Phone", "Utilities"], reason: "Phone provider" },
  { pattern: /bank fee|service charge|overdraft|wire fee|monthly fee/, categories: ["Commissions and Fees › Bank Fees", "Commissions and Fees"], reason: "Bank fee description" },
  { pattern: /expedia|booking\.com|agoda|hotels\.com|ota commission/, categories: ["Commissions and Fees › OTA Commission (paid separately)", "Commissions and Fees"], reason: "OTA fee or commission" },
  { pattern: /insurance|allstate|state farm|travelers|liberty mutual/, categories: ["Insurance › Property Insurance", "Insurance"], reason: "Insurance merchant" },
  { pattern: /pest|terminix|orkin/, categories: ["Other Expenses › Pest Control", "Other Expenses"], reason: "Pest-control merchant" },
  { pattern: /office depot|staples|postage|usps/, categories: ["Office Expense › Office Supplies", "Office Expense"], reason: "Office or postage merchant" },
  { pattern: /ecolab|janitorial|cleaning chemical|guest supply|amenit/, categories: ["Supplies › Cleaning Chemicals", "Supplies › Housekeeping Supplies", "Supplies"], reason: "Hotel cleaning or guest supplies" },
  { pattern: /linen|towel|laundry supply/, categories: ["Supplies › Linens & Towels", "Supplies › Laundry Supplies", "Supplies"], reason: "Linen or laundry supplies" },
  { pattern: /plumb|hvac|electrician|appliance repair|maintenance service/, categories: ["Repairs and Maintenance › General Repairs", "Repairs and Maintenance"], reason: "Repair or maintenance merchant" },
  { pattern: /accounting|bookkeep|legal|attorney|consulting/, categories: ["Legal and Professional › Accounting / CA", "Legal and Professional"], reason: "Professional service merchant" },
  { pattern: /software|subscription|microsoft|google workspace|quickbooks/, categories: ["Office Expense › Software & PMS", "Office Expense"], reason: "Software subscription" },
  { pattern: /property tax|business license|permit/, categories: ["Taxes and Licenses › Property Tax", "Taxes and Licenses"], reason: "Tax, license, or permit" },
  { pattern: /restaurant|cafe|doordash|grubhub/, categories: ["Meals"], reason: "Meal merchant" },
  { pattern: /fuel|gas station|chevron|shell|exxon/, categories: ["Car and Truck › Fuel", "Car and Truck"], reason: "Vehicle fuel merchant" },
];

const NON_EXPENSES: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /transfer (?:to|from)|internal transfer|account transfer|zelle transfer/, reason: "Likely transfer between accounts; transfers are not operating expenses" },
  { pattern: /credit card payment|cardmember service|payment thank you|autopay payment/, reason: "Likely credit-card payment; import the underlying card purchases instead" },
  { pattern: /payroll|adp|gusto|paychex/, reason: "Likely payroll already recorded in the Payroll section" },
  { pattern: /atm withdrawal|cash withdrawal/, reason: "Cash withdrawal does not identify what the cash was spent on" },
  { pattern: /owner draw|owner withdrawal/, reason: "Owner withdrawal is equity, not an operating expense" },
];

export function classifyStatementTransaction(input: {
  transaction: ParsedStatementTransaction;
  categories: string[];
  savedRules: Map<string, string>;
  historicalCategories: Map<string, string>;
}): CategorySuggestion {
  const key = merchantKey(input.transaction.description);
  const vendor = vendorName(input.transaction.description);
  if (input.transaction.direction === "credit") return { merchantKey: key, vendor, category: null, confidence: "blocked", status: "excluded", reason: "Bank credit or refund; it must not become a new expense" };
  const normalizedDescription = input.transaction.description.toLowerCase();
  const nonExpense = NON_EXPENSES.find((rule) => rule.pattern.test(normalizedDescription));
  if (nonExpense) return { merchantKey: key, vendor, category: null, confidence: "blocked", status: "excluded", reason: nonExpense.reason };
  const saved = input.savedRules.get(key);
  if (saved && input.categories.includes(saved)) return { merchantKey: key, vendor, category: saved, confidence: "high", status: "ready", reason: "Confirmed merchant rule for this property" };
  const historical = input.historicalCategories.get(key);
  if (historical && input.categories.includes(historical)) return { merchantKey: key, vendor, category: historical, confidence: "high", status: "ready", reason: "Same merchant was categorized this way before" };
  if (/home depot|lowe'?s|walmart|amazon|costco/.test(input.transaction.description.toLowerCase())) {
    return { merchantKey: key, vendor, category: categoryFrom(input.categories, ["Supplies", "Other Expenses › Miscellaneous"]), confidence: "low", status: "review", reason: "This merchant sells items from several expense categories" };
  }
  const keyword = KEYWORD_RULES.find((rule) => rule.pattern.test(normalizedDescription));
  const category = keyword ? categoryFrom(input.categories, keyword.categories) : null;
  if (category) return { merchantKey: key, vendor, category, confidence: "medium", status: "ready", reason: keyword!.reason };
  return { merchantKey: key, vendor, category: categoryFrom(input.categories, ["Other Expenses › Miscellaneous", "Other Expenses"]), confidence: "low", status: "review", reason: "No confirmed merchant rule; choose the category before posting" };
}
