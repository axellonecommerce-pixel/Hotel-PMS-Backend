import type { TransactionSql } from "postgres";

import type { PropertySession } from "@/server/auth/authorization";
import { bankAccountFor, creditAccountFor, isBankMethod, payOut, type BankAccount, type CashSource } from "@/server/finance/cash-sources";
import { postProductionLedger } from "@/server/finance/production-finance";

type Tx = TransactionSql<Record<string, never>>;

export type ProductionExpenseInput = {
  date: string;
  category: string;
  vendor: string;
  description: string;
  paymentMethod: string;
  amountCents: number;
  cashSource?: CashSource | null;
  bankAccountId?: string | null;
};

/** One accounting path for manual expenses and approved statement rows. */
export async function createProductionExpense(tx: Tx, session: Pick<PropertySession, "propertyId" | "authUserId">, input: ProductionExpenseInput) {
  const bankAccount: BankAccount | null = isBankMethod(input.paymentMethod)
    ? await bankAccountFor(tx, session.propertyId, input.bankAccountId)
    : null;
  const [vendor] = await tx<Array<{ id: string }>>`
    insert into vendors (property_id,name) values (${session.propertyId}::uuid,${input.vendor.trim()})
    on conflict (property_id,name) do update set name=excluded.name
    returning id
  `;
  const [expense] = await tx<Array<{ id: string }>>`
    insert into expenses (property_id,vendor_id,expense_date,category,description,payment_method,amount_cents,cash_source,bank_account_id)
    values (${session.propertyId}::uuid,${vendor.id}::uuid,${input.date}::date,${input.category},${input.description},${input.paymentMethod},${input.amountCents},${input.cashSource ?? null},${bankAccount?.id ?? null}::uuid)
    returning id
  `;
  const source = input.cashSource ?? (bankAccount ? "bank" as const : null);
  if (source) await payOut(tx, {
    propertyId: session.propertyId,
    authUserId: session.authUserId,
    source,
    bankAccount,
    amountCents: input.amountCents,
    kind: "expense",
    resourceType: "expense",
    resourceId: expense.id,
    paidTo: input.vendor,
    reason: `Expense · ${input.category}`,
    description: `${input.vendor} · ${input.description}`,
    businessDate: input.date,
  });
  await postProductionLedger(tx, {
    propertyId: session.propertyId,
    businessDate: input.date,
    resourceType: "expense",
    resourceId: expense.id,
    description: input.description,
    debitAccount: `Expense:${input.category}`,
    creditAccount: creditAccountFor(input.paymentMethod, input.cashSource, bankAccount),
    amountCents: input.amountCents,
  });
  return { id: expense.id, vendorId: vendor.id, bankAccount };
}
