import { z } from "zod";

import { propertyAccessResponse, requirePropertySession } from "@/server/auth/property-session";
import { withRequestContext } from "@/server/db/request-context";
import { hasProductionDatabase, productionSql } from "@/server/db/production";
import { configuredExpenseCategories } from "@/server/expenses/expense-categories";

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
});
const bodySchema = z.object({ rows: z.array(z.object({
  transactionId: z.string().uuid(), vendor: z.string().trim().max(120), category: z.string().trim().min(1).max(200).nullable(),
  description: z.string().trim().max(500), date: isoDate, status: z.enum(["ready", "review"]),
  confidence: z.enum(["high", "medium", "low"]), reason: z.string().trim().min(1).max(300),
})).max(500) });

async function routePATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const session = await requirePropertySession(request, "expenses.manage");
    if (!hasProductionDatabase()) return Response.json({ error: "Bank statement imports need the PMS database." }, { status: 503 });
    const { id } = await context.params;
    const parsed = bodySchema.safeParse(await request.json());
    if (!parsed.success) return Response.json({ error: "A review row has missing or invalid details." }, { status: 400 });
    await productionSql().begin(async (tx) => {
      const [statementImport] = await tx<Array<{ id: string }>>`
        select id from bank_statement_imports where id=${id}::uuid and property_id=${session.propertyId}::uuid for update
      `;
      if (!statementImport) throw new Error("IMPORT_NOT_FOUND");
      const [settingsRow] = await tx<Array<{ value: unknown }>>`
        select value from property_settings where property_id=${session.propertyId}::uuid and key='application_settings'
      `;
      const categories = new Set(configuredExpenseCategories(settingsRow?.value));
      for (const row of parsed.data.rows) {
        if (row.category && !categories.has(row.category)) throw new Error("INVALID_CATEGORY");
        await tx`
          update bank_statement_transactions
          set suggested_vendor=${row.vendor},suggested_category=${row.category},transaction_date=${row.date}::date,description=${row.description},
            status=${row.category ? row.status : "review"},confidence=${row.confidence},suggestion_reason=${row.reason},updated_at=now()
          where id=${row.transactionId}::uuid and import_id=${statementImport.id}::uuid and property_id=${session.propertyId}::uuid
            and status not in ('posted','excluded','duplicate')
        `;
      }
    });
    return Response.json({ saved: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message === "IMPORT_NOT_FOUND") return Response.json({ error: "Statement import was not found." }, { status: 404 });
    if (message === "INVALID_CATEGORY") return Response.json({ error: "Choose one of this hotel's expense categories." }, { status: 400 });
    return propertyAccessResponse(error);
  }
}

export const PATCH = withRequestContext(routePATCH);
