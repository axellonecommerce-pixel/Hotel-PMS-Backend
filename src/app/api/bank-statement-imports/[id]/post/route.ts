import { z } from "zod";

import { propertyAccessResponse, requirePropertySession } from "@/server/auth/property-session";
import { withRequestContext } from "@/server/db/request-context";
import { hasProductionDatabase, productionSql } from "@/server/db/production";
import { createProductionExpense } from "@/server/expenses/create-expense";
import { configuredExpenseCategories } from "@/server/expenses/expense-categories";
import { BankAccountError } from "@/server/finance/cash-sources";
import { withIdempotency } from "@/server/http/idempotency";

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
});
const bodySchema = z.object({ rows: z.array(z.object({
  transactionId: z.string().uuid(), vendor: z.string().trim().min(1).max(120), category: z.string().trim().min(1).max(200),
  description: z.string().trim().min(1).max(500), date: isoDate,
})).min(1).max(500) });

async function handlePOST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const session = await requirePropertySession(request, "expenses.manage");
    if (!hasProductionDatabase()) return Response.json({ error: "Bank statement imports need the PMS database." }, { status: 503 });
    const { id } = await context.params;
    const parsed = bodySchema.safeParse(await request.json());
    if (!parsed.success) return Response.json({ error: "Choose valid statement rows to post." }, { status: 400 });
    const ids = parsed.data.rows.map((row) => row.transactionId);
    if (new Set(ids).size !== ids.length) return Response.json({ error: "The same statement row was selected more than once." }, { status: 400 });

    const result = await productionSql().begin(async (tx) => {
      const [statementImport] = await tx<Array<{ id: string; bankAccountId: string }>>`
        select id,bank_account_id as "bankAccountId" from bank_statement_imports
        where id=${id}::uuid and property_id=${session.propertyId}::uuid for update
      `;
      if (!statementImport) throw new Error("IMPORT_NOT_FOUND");
      const [settingsRow] = await tx<Array<{ value: unknown }>>`
        select value from property_settings where property_id=${session.propertyId}::uuid and key='application_settings'
      `;
      const categories = new Set(configuredExpenseCategories(settingsRow?.value));
      const created: Array<{ id: string; transactionId: string }> = [];
      for (const edited of parsed.data.rows) {
        if (!categories.has(edited.category)) throw new Error(`INVALID_CATEGORY:${edited.category}`);
        const [row] = await tx<Array<{ id: string; merchantKey: string; direction: string; amountCents: number; status: string }>>`
          select id,normalized_merchant as "merchantKey",direction,amount_cents as "amountCents",status
          from bank_statement_transactions
          where id=${edited.transactionId}::uuid and import_id=${statementImport.id}::uuid and property_id=${session.propertyId}::uuid for update
        `;
        if (!row) throw new Error("ROW_NOT_FOUND");
        if (row.direction !== "debit" || ["excluded", "duplicate"].includes(row.status)) throw new Error("ROW_BLOCKED");
        if (row.status === "posted") throw new Error("ROW_POSTED");
        const expense = await createProductionExpense(tx, session, {
          date: edited.date, category: edited.category, vendor: edited.vendor, description: edited.description,
          paymentMethod: "Bank Transfer", amountCents: row.amountCents, bankAccountId: statementImport.bankAccountId,
        });
        await tx`
          update bank_statement_transactions set status='posted',expense_id=${expense.id}::uuid,suggested_vendor=${edited.vendor},suggested_category=${edited.category},transaction_date=${edited.date}::date,description=${edited.description},updated_at=now()
          where id=${row.id}::uuid
        `;
        await tx`
          insert into expense_category_rules (property_id,merchant_key,category,times_confirmed,created_by_auth_user_id)
          values (${session.propertyId}::uuid,${row.merchantKey},${edited.category},1,${session.authUserId}::uuid)
          on conflict (property_id,merchant_key) do update set category=excluded.category,times_confirmed=expense_category_rules.times_confirmed+1,updated_at=now()
        `;
        created.push({ id: expense.id, transactionId: row.id });
      }
      const [counts] = await tx<Array<{ actionable: number; posted: number }>>`
        select count(*) filter (where direction='debit' and status not in ('excluded','duplicate'))::int as actionable,
          count(*) filter (where status='posted')::int as posted
        from bank_statement_transactions where import_id=${statementImport.id}::uuid
      `;
      const status = counts.posted === counts.actionable ? "posted" : counts.posted > 0 ? "partially_posted" : "reviewing";
      await tx`update bank_statement_imports set posted_count=${counts.posted},status=${status},updated_at=now() where id=${statementImport.id}::uuid`;
      return { created, postedCount: counts.posted, status };
    });
    return Response.json(result, { status: 201 });
  } catch (error) {
    if (error instanceof BankAccountError) return Response.json({ error: error.message }, { status: 409 });
    const message = error instanceof Error ? error.message : "";
    if (message === "IMPORT_NOT_FOUND") return Response.json({ error: "Statement import was not found." }, { status: 404 });
    if (message === "ROW_NOT_FOUND") return Response.json({ error: "A selected statement row was not found." }, { status: 404 });
    if (message === "ROW_BLOCKED") return Response.json({ error: "Credits, transfers, and duplicates cannot be posted as expenses." }, { status: 409 });
    if (message === "ROW_POSTED") return Response.json({ error: "A selected statement row was already posted." }, { status: 409 });
    if (message.startsWith("INVALID_CATEGORY:")) return Response.json({ error: "Choose one of this hotel's expense categories." }, { status: 400 });
    return propertyAccessResponse(error);
  }
}

export const POST = withRequestContext(withIdempotency(handlePOST));
