import { propertyAccessResponse, requirePropertySession } from "@/server/auth/property-session";
import { hasProductionDatabase, productionSql } from "@/server/db/production";
import { classifyStatementTransaction, merchantKey } from "@/server/expenses/bank-statement-classifier";
import { configuredExpenseCategories } from "@/server/expenses/expense-categories";
import { parseBankStatement } from "@/server/expenses/bank-statement-parser";
import { extractPdfText } from "@/server/expenses/pdf-text";
import { withRequestContext } from "@/server/db/request-context";
import { z } from "zod";

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const formats = new Set(["csv", "ofx", "qfx", "pdf"]);

async function sha256(value: Uint8Array | string) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  const stable = new Uint8Array(bytes.byteLength);
  stable.set(bytes);
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", stable.buffer))).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function handlePOST(request: Request) {
  try {
    const session = await requirePropertySession(request, "expenses.manage");
    if (!hasProductionDatabase()) return Response.json({ error: "Bank statement imports need the PMS database." }, { status: 503 });
    const form = await request.formData();
    const file = form.get("file");
    const bankAccountId = form.get("bankAccountId");
    const accountId = z.string().uuid().safeParse(bankAccountId);
    if (!(file instanceof File) || !accountId.success) return Response.json({ error: "Choose a bank account and statement file." }, { status: 400 });
    if (file.size === 0 || file.size > MAX_FILE_BYTES) return Response.json({ error: "Choose a statement file smaller than 10 MB." }, { status: 400 });
    const format = file.name.split(".").pop()?.toLowerCase() ?? "";
    if (!formats.has(format)) return Response.json({ error: "Upload a CSV, OFX, QFX, or text-based PDF statement." }, { status: 400 });

    const bytes = new Uint8Array(await file.arrayBuffer());
    const fileHash = await sha256(bytes);
    const sql = productionSql();
    const [account] = await sql<Array<{ id: string; name: string }>>`
      select id,name from bank_accounts where id=${accountId.data}::uuid and property_id=${session.propertyId}::uuid and active=true
    `;
    if (!account) return Response.json({ error: "Choose an active bank account for this hotel." }, { status: 400 });
    const [settingsRow] = await sql<Array<{ value: unknown }>>`
      select value from property_settings where property_id=${session.propertyId}::uuid and key='application_settings'
    `;
    const categories = configuredExpenseCategories(settingsRow?.value);
    const [already] = await sql<Array<{ id: string; status: string }>>`
      select id,status from bank_statement_imports where property_id=${session.propertyId}::uuid and bank_account_id=${accountId.data}::uuid and file_hash=${fileHash}
    `;
    if (already?.status === "posted") return Response.json({ error: "This statement was already imported and fully posted.", importId: already.id }, { status: 409 });
    if (already) {
      const transactions = await sql<Array<Record<string, unknown>>>`
        select id,row_number as "rowNumber",transaction_date::text as date,description,normalized_merchant as "merchantKey",suggested_vendor as vendor,reference,direction,amount_cents as "amountCents",suggested_category as category,confidence,suggestion_reason as reason,status,duplicate_expense_id as "duplicateExpenseId"
        from bank_statement_transactions where import_id=${already.id}::uuid order by row_number
      `;
      return Response.json({ importId: already.id, account, categories, transactions, resumed: true });
    }

    const text = format === "pdf" ? await extractPdfText(bytes) : new TextDecoder().decode(bytes);
    const parsed = parseBankStatement(text, format as "csv" | "ofx" | "qfx" | "pdf");
    if (!parsed.length) return Response.json({ error: "No recognizable transactions were found in this statement." }, { status: 400 });

    const rules = await sql<Array<{ merchantKey: string; category: string }>>`
      select merchant_key as "merchantKey",category from expense_category_rules where property_id=${session.propertyId}::uuid
    `;
    const savedRules = new Map(rules.map((rule) => [rule.merchantKey, rule.category]));
    const history = await sql<Array<{ vendor: string; description: string; category: string }>>`
      select coalesce(v.name,'' ) as vendor,e.description,e.category from expenses e left join vendors v on v.id=e.vendor_id
      where e.property_id=${session.propertyId}::uuid order by e.created_at desc limit 2000
    `;
    const historicalCategories = new Map<string, string>();
    for (const expense of history) {
      for (const source of [expense.vendor, expense.description, `${expense.vendor} ${expense.description}`]) {
        const key = merchantKey(source);
        if (key && !historicalCategories.has(key)) historicalCategories.set(key, expense.category);
      }
    }
    const expenseCandidates = await sql<Array<{ id: string; date: string; amountCents: number; vendor: string; description: string }>>`
      select e.id,e.expense_date::text as date,e.amount_cents as "amountCents",coalesce(v.name,'') as vendor,e.description
      from expenses e left join vendors v on v.id=e.vendor_id where e.property_id=${session.propertyId}::uuid
    `;
    const priorFingerprints = new Set((await sql<Array<{ fingerprint: string }>>`
      select fingerprint from bank_statement_transactions where property_id=${session.propertyId}::uuid and status='posted'
    `).map((row) => row.fingerprint));

    const prepared = [] as Array<{
      rowNumber: number; fingerprint: string; date: string; description: string; merchantKey: string; vendor: string; reference?: string;
      direction: "debit" | "credit"; amountCents: number; category: string | null; confidence: "high" | "medium" | "low" | "blocked";
      reason: string; status: "ready" | "review" | "excluded" | "duplicate"; duplicateExpenseId: string | null; raw: Record<string, string>;
    }>;
    for (const [index, transaction] of parsed.entries()) {
      const suggestion = classifyStatementTransaction({ transaction, categories, savedRules, historicalCategories });
      const fingerprint = await sha256(`${transaction.date}|${transaction.amountCents}|${suggestion.merchantKey}|${transaction.reference ?? ""}`);
      const duplicate = transaction.direction === "debit" && suggestion.merchantKey ? expenseCandidates.find((expense) => {
        const existingMerchant = merchantKey(`${expense.vendor} ${expense.description}`);
        return expense.date === transaction.date && expense.amountCents === transaction.amountCents && Boolean(existingMerchant)
          && (existingMerchant.includes(suggestion.merchantKey) || suggestion.merchantKey.includes(existingMerchant));
      }) : undefined;
      const isDuplicate = Boolean(duplicate || priorFingerprints.has(fingerprint));
      prepared.push({ rowNumber: index + 1, fingerprint, date: transaction.date, description: transaction.description,
        merchantKey: suggestion.merchantKey || `row-${index + 1}`, vendor: suggestion.vendor, reference: transaction.reference,
        direction: transaction.direction, amountCents: transaction.amountCents, category: suggestion.category,
        confidence: isDuplicate ? "blocked" : suggestion.confidence, reason: isDuplicate ? "A matching expense already exists" : suggestion.reason,
        status: isDuplicate ? "duplicate" : suggestion.status, duplicateExpenseId: duplicate?.id ?? null, raw: transaction.raw });
    }

    const result = await sql.begin(async (tx) => {
      const [created] = await tx<Array<{ id: string }>>`
        insert into bank_statement_imports (property_id,bank_account_id,file_name,file_hash,format,transaction_count,created_by_auth_user_id)
        values (${session.propertyId}::uuid,${accountId.data}::uuid,${file.name.slice(0,255)},${fileHash},${format},${prepared.length},${session.authUserId}::uuid) returning id
      `;
      const rows = [] as Array<Record<string, unknown>>;
      for (const item of prepared) {
        const [row] = await tx<Array<Record<string, unknown>>>`
          insert into bank_statement_transactions
            (property_id,import_id,row_number,fingerprint,transaction_date,description,normalized_merchant,suggested_vendor,reference,direction,amount_cents,suggested_category,confidence,suggestion_reason,status,duplicate_expense_id,raw_data)
          values (${session.propertyId}::uuid,${created.id}::uuid,${item.rowNumber},${item.fingerprint},${item.date}::date,${item.description},${item.merchantKey},${item.vendor},${item.reference ?? null},${item.direction},${item.amountCents},${item.category},${item.confidence},${item.reason},${item.status},${item.duplicateExpenseId}::uuid,${tx.json(item.raw as never)})
          returning id,row_number as "rowNumber",transaction_date::text as date,description,normalized_merchant as "merchantKey",suggested_vendor as vendor,reference,direction,amount_cents as "amountCents",suggested_category as category,confidence,suggestion_reason as reason,status,duplicate_expense_id as "duplicateExpenseId"
        `;
        rows.push(row);
      }
      return { importId: created.id, account, categories, transactions: rows };
    });
    return Response.json(result, { status: 201 });
  } catch (error) {
    const message = error instanceof Error ? error.message : "The bank statement could not be read.";
    if (/^(The CSV|No transactions|The PDF|Invalid PDF|PasswordException|No recognizable)/i.test(message)) return Response.json({ error: message }, { status: 400 });
    return propertyAccessResponse(error);
  }
}

export const POST = withRequestContext(handlePOST);
