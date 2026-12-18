import { describe, expect, test } from "bun:test";

import { parseStatementCsv, parseStatementOfx, parseStatementPdfText } from "./bank-statement-parser";

describe("bank statement parsing", () => {
  test("reads a quoted CSV with separate debit and credit columns", () => {
    const rows = parseStatementCsv(`Transaction Date,Description,Debit,Credit,Reference\n12/01/2026,"PACIFIC GAS, ELECTRIC",184.23,,ABC1\n12/02/2026,Guest refund,,25.00,ABC2`);
    expect(rows).toEqual([
      { date: "2026-12-01", description: "PACIFIC GAS, ELECTRIC", amountCents: 18423, direction: "debit", reference: "ABC1", raw: { "transaction date": "12/01/2026", description: "PACIFIC GAS, ELECTRIC", debit: "184.23", credit: "", reference: "ABC1" } },
      { date: "2026-12-02", description: "Guest refund", amountCents: 2500, direction: "credit", reference: "ABC2", raw: { "transaction date": "12/02/2026", description: "Guest refund", debit: "", credit: "25.00", reference: "ABC2" } },
    ]);
  });

  test("reads signed amount CSV and OFX transactions", () => {
    expect(parseStatementCsv(`Date,Description,Amount\n2026-12-03,Water District,-91.20`)[0]).toMatchObject({ direction: "debit", amountCents: 9120 });
    const ofx = `<OFX><BANKTRANLIST><STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261204120000<TRNAMT>-45.67<FITID>FIT-1<NAME>ECOLAB<MEMO>Cleaning supplies</STMTTRN></BANKTRANLIST></OFX>`;
    expect(parseStatementOfx(ofx)[0]).toMatchObject({ date: "2026-12-04", direction: "debit", amountCents: 4567, reference: "FIT-1", description: "ECOLAB · Cleaning supplies" });
  });

  test("reads transaction rows extracted from a PDF", () => {
    expect(parseStatementPdfText("12/05/2026 Waste Management -125.50")[0]).toMatchObject({ date: "2026-12-05", direction: "debit", amountCents: 12550 });
  });

  test("uses the statement year when PDF rows contain only month and day", () => {
    const rows = parseStatementPdfText("Statement period December 2026\n12/15 Hotel Supply (42.10)");
    expect(rows[0]).toMatchObject({ date: "2026-12-15", amountCents: 4210, direction: "debit" });
  });
});
