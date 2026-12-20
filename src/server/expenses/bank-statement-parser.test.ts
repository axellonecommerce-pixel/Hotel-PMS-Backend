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

  test("reads Bank of Baroda rows with Indian amounts, Cr balances, and continuation lines", () => {
    const rows = parseStatementPdfText(`Statement of account for the period of 01-04-2024 to 30-04-2024
DATE PARTICULARS CHQ.NO. WITHDRAWALS DEPOSITS BALANCE
01-04-24 OPENING BALANCE 81,577.00Cr
02-04-24 DIGITA-MUMBAI/ 51,900.00 1,33,477.00Cr
NEFT-IDIBH24093186190-Jani Varshaben
03-04-24 MBK/4095612141 61214164 5,000.00 1,28,477.00Cr
MBK/409561214164/16:00:06/faruk bhai
transaction(s) in the statement are correct.`);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ date: "2024-04-02", amountCents: 5_190_000, direction: "credit" });
    expect(rows[0]?.description).toContain("Jani Varshaben");
    expect(rows[1]).toMatchObject({ date: "2024-04-03", amountCents: 500_000, direction: "debit" });
    expect(rows[1]?.description).toBe("MBK/4095612141 61214164 MBK/409561214164/16:00:06/faruk bhai");
  });
});
