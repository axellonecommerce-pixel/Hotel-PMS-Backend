import type { Sql, TransactionSql } from "postgres";

type Db = Sql | TransactionSql<Record<string, never>>;

/**
 * Expense accounts that are not entered on the Expenses screen or paid
 * through Payroll: drawer paid outs, OTA commission, bad debt, card and bank
 * fees, and cash over/short. Their only record is the ledger. Entered
 * expenses ("Expense:…") and wages ("Payroll Expense") come from their own
 * records, so they are left out here.
 */
export const LEDGER_ONLY_EXPENSE_ACCOUNTS = ["Paid Outs", "OTA Commission Expense", "Bad Debt Expense", "Card Processing Fees", "Bank Fees & Adjustments", "Cash Over/Short"];

const CATEGORY: Record<string, string> = {
  "Paid Outs": "Paid Out",
  "OTA Commission Expense": "OTA Commission",
  "Bad Debt Expense": "Bad Debt",
  "Card Processing Fees": "Card Fees",
  "Bank Fees & Adjustments": "Bank Fees",
  "Cash Over/Short": "Cash Over/Short",
};

export type LedgerExpense = { id: string; date: string; category: string; vendor: string; description: string; amountCents: number };

/**
 * One row per thing (a paid out, a booking's commission) per day, net of any
 * reversal that day, so a commission booked and reversed on the same day does
 * not show. Read-only; ids start with "ledger-".
 */
export async function ledgerOnlyExpenses(db: Db, propertyId: string, range: { start: string; end: string }) {
  const rows = await db<Array<{ date: string; account: string; resourceId: string | null; description: string; amountCents: number }>>`
    select business_date::text as date, account, resource_id::text as "resourceId",
      (array_agg(description order by (debit_cents>0) desc, created_at))[1] as description,
      sum(debit_cents - credit_cents)::int as "amountCents"
    from ledger_entries
    where property_id=${propertyId}::uuid and account = any(${LEDGER_ONLY_EXPENSE_ACCOUNTS}::text[])
      and business_date between ${range.start}::date and ${range.end}::date
    group by business_date, account, resource_id
    having sum(debit_cents - credit_cents) <> 0
  `;
  return rows.map((row): LedgerExpense => {
    const parts = row.description.split(" · ");
    const paidTo = parts.map((part) => /^Paid out to (.+)$/.exec(part)?.[1]).find(Boolean);
    return {
      id: `ledger-${row.account}-${row.resourceId ?? "none"}-${row.date}`,
      date: row.date,
      category: CATEGORY[row.account] ?? row.account,
      vendor: paidTo ?? (row.account === "OTA Commission Expense" ? parts[parts.length - 1] ?? "OTA" : "Other"),
      description: row.description,
      amountCents: row.amountCents,
    };
  });
}

/** Every expense account in the ledger (what the Trial Balance and P&L count). */
export const ledgerExpenseCondition = (db: Db) => db`(account like 'Expense:%' or account = any(${["Payroll Expense", ...LEDGER_ONLY_EXPENSE_ACCOUNTS]}::text[]))`;
