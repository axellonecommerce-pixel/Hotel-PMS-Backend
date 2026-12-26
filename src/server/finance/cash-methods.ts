/**
 * Guest payment methods the clerk takes as cash into the front-desk drawer
 * (lower case). One list for every rule that needs it: the shift's expected
 * cash, the ledger ("Cash" drawer account), the Revenue page's Cash column,
 * and the card & check deposits list (which leaves these out). A method that
 * only contains the word, such as "Cash App", is not drawer cash.
 */
export const DRAWER_CASH_METHODS: string[] = ["cash", "hotel pay cash"];

export const isDrawerCashPayment = (method: string | null | undefined) =>
  DRAWER_CASH_METHODS.includes((method ?? "").trim().toLowerCase());
