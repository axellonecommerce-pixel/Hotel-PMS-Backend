export type StatementDirection = "debit" | "credit";

export type ParsedStatementTransaction = {
  date: string;
  description: string;
  amountCents: number;
  direction: StatementDirection;
  reference?: string;
  raw: Record<string, string>;
};

const moneyCents = (raw: string | undefined) => {
  if (!raw?.trim()) return undefined;
  const negative = /^\s*\(/.test(raw) || /-\s*$/.test(raw);
  const cleaned = raw.replace(/[,$£€()\s]/g, "").replace(/-$/, "");
  const value = Number(cleaned);
  if (!Number.isFinite(value)) return undefined;
  return Math.round((negative ? -Math.abs(value) : value) * 100);
};

function isoDate(raw: string | undefined) {
  if (!raw?.trim()) return undefined;
  const value = raw.trim();
  let match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(value);
  if (!match) match = /^(\d{4})(\d{2})(\d{2})/.exec(value);
  if (match) return `${match[1]}-${match[2]!.padStart(2, "0")}-${match[3]!.padStart(2, "0")}`;
  match = /^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})/.exec(value);
  if (!match) return undefined;
  const year = match[3]!.length === 2 ? 2000 + Number(match[3]) : Number(match[3]);
  const month = Number(match[1]);
  const day = Number(match[2]);
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function csvRows(text: string, delimiter: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === '"') {
      if (quoted && text[index + 1] === '"') { field += '"'; index += 1; }
      else quoted = !quoted;
    } else if (char === delimiter && !quoted) {
      row.push(field.trim()); field = "";
    } else if ((char === "\n" || char === "\r") && !quoted) {
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      row.push(field.trim()); field = "";
      if (row.some(Boolean)) rows.push(row);
      row = [];
    } else field += char;
  }
  row.push(field.trim());
  if (row.some(Boolean)) rows.push(row);
  return rows;
}

const normalizedHeader = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const firstColumn = (headers: string[], candidates: RegExp[]) => headers.findIndex((header) => candidates.some((candidate) => candidate.test(header)));

export function parseStatementCsv(text: string): ParsedStatementTransaction[] {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  const delimiter = [",", "\t", ";"].sort((left, right) => firstLine.split(right).length - firstLine.split(left).length)[0]!;
  const rows = csvRows(text.replace(/^\uFEFF/, ""), delimiter);
  const headerAt = rows.slice(0, 12).findIndex((row) => {
    const headers = row.map(normalizedHeader);
    return headers.some((header) => /^(date|transaction date|posting date|posted date)$/.test(header))
      && headers.some((header) => /amount|debit|withdrawal|credit|deposit/.test(header));
  });
  if (headerAt < 0) throw new Error("The CSV needs date, description, and amount/debit columns.");
  const headers = rows[headerAt]!.map(normalizedHeader);
  const dateAt = firstColumn(headers, [/^transaction date$/, /^posting date$/, /^posted date$/, /^date$/]);
  const descriptionAt = firstColumn(headers, [/^description$/, /^details?$/, /^memo$/, /^name$/, /^payee$/, /^transaction$/]);
  const amountAt = firstColumn(headers, [/^amount$/, /^transaction amount$/]);
  const debitAt = firstColumn(headers, [/^debit$/, /^withdrawal/, /^money out$/, /^charges?$/]);
  const creditAt = firstColumn(headers, [/^credit$/, /^deposit/, /^money in$/]);
  const typeAt = firstColumn(headers, [/^type$/, /^transaction type$/, /^debit credit$/]);
  const referenceAt = firstColumn(headers, [/reference/, /^check/, /^cheque/, /^id$/]);
  if (dateAt < 0 || descriptionAt < 0 || (amountAt < 0 && debitAt < 0 && creditAt < 0)) throw new Error("The CSV columns could not be recognized.");

  return rows.slice(headerAt + 1).flatMap((row) => {
    const raw = Object.fromEntries(headers.map((header, index) => [header || `column-${index + 1}`, row[index] ?? ""]));
    const date = isoDate(row[dateAt]);
    const description = row[descriptionAt]?.trim();
    const debit = debitAt >= 0 ? moneyCents(row[debitAt]) : undefined;
    const credit = creditAt >= 0 ? moneyCents(row[creditAt]) : undefined;
    const amount = amountAt >= 0 ? moneyCents(row[amountAt]) : undefined;
    const type = typeAt >= 0 ? row[typeAt]?.toLowerCase() ?? "" : "";
    let direction: StatementDirection;
    let amountCents: number;
    if (debit !== undefined && debit !== 0) { direction = "debit"; amountCents = Math.abs(debit); }
    else if (credit !== undefined && credit !== 0) { direction = "credit"; amountCents = Math.abs(credit); }
    else if (amount !== undefined && amount !== 0) {
      direction = /debit|withdraw|purchase|payment/.test(type) ? "debit" : /credit|deposit|refund/.test(type) ? "credit" : amount < 0 ? "debit" : "credit";
      amountCents = Math.abs(amount);
    } else return [];
    if (!date || !description || amountCents <= 0) return [];
    return [{ date, description, amountCents, direction, reference: referenceAt >= 0 ? row[referenceAt]?.trim() || undefined : undefined, raw }];
  });
}

const ofxValue = (block: string, tag: string) => new RegExp(`<${tag}>([^<\r\n]+)`, "i").exec(block)?.[1]?.trim();

export function parseStatementOfx(text: string): ParsedStatementTransaction[] {
  const blocks = text.match(/<STMTTRN>[\s\S]*?(?:<\/STMTTRN>|(?=<STMTTRN>|<\/BANKTRANLIST>))/gi) ?? [];
  const parsed = blocks.flatMap((block) => {
    const date = isoDate(ofxValue(block, "DTPOSTED"));
    const amount = moneyCents(ofxValue(block, "TRNAMT"));
    const name = ofxValue(block, "NAME") ?? "";
    const memo = ofxValue(block, "MEMO") ?? "";
    const description = [name, memo && memo !== name ? memo : ""].filter(Boolean).join(" · ");
    if (!date || amount === undefined || amount === 0 || !description) return [];
    return [{
      date,
      description,
      amountCents: Math.abs(amount),
      direction: amount < 0 ? "debit" as const : "credit" as const,
      reference: ofxValue(block, "FITID") ?? undefined,
      raw: { type: ofxValue(block, "TRNTYPE") ?? "", name, memo, amount: ofxValue(block, "TRNAMT") ?? "" },
    }];
  });
  if (!parsed.length) throw new Error("No transactions were found in the OFX/QFX statement.");
  return parsed;
}

/** Heuristic for text extracted from a PDF. Unclear lines remain review-only. */
export function parseStatementPdfText(text: string): ParsedStatementTransaction[] {
  const transactions: ParsedStatementTransaction[] = [];
  const statementYear = /\b(20\d{2})\b/.exec(text)?.[1] ?? String(new Date().getUTCFullYear());
  for (const line of text.split(/\r?\n/).map((value) => value.replace(/\s+/g, " ").trim()).filter(Boolean)) {
    const match = /^(\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?|\d{4}[/-]\d{1,2}[/-]\d{1,2})\s+(.+?)\s+(-?\(?[$]?\d[\d,]*\.\d{2}\)?)$/.exec(line);
    if (!match) continue;
    const date = isoDate(/^\d{1,2}[/-]\d{1,2}$/.test(match[1]!) ? `${match[1]}/${statementYear}` : match[1]);
    const amount = moneyCents(match[3]);
    if (!date || amount === undefined || amount === 0) continue;
    transactions.push({ date, description: match[2]!, amountCents: Math.abs(amount), direction: amount < 0 || /^\(/.test(match[3]!) ? "debit" : "credit", raw: { line } });
  }
  if (!transactions.length) throw new Error("The PDF text did not contain recognizable transaction rows. Export CSV, OFX, or QFX from the bank for the most reliable import.");
  return transactions;
}

export function parseBankStatement(text: string, format: "csv" | "ofx" | "qfx" | "pdf") {
  return format === "csv" ? parseStatementCsv(text) : format === "pdf" ? parseStatementPdfText(text) : parseStatementOfx(text);
}
