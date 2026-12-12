import type { EngineSheet } from "../engineClient";
import { normalizeCurrency, toDecimal } from "../validation/normalize";

/**
 * Deterministic mapping of spreadsheet rows to invoice records (no AI).
 * Spreadsheets are ledgers: every row with an invoice number or total becomes a
 * ledger_row record that can be reconciled against PDF invoices.
 */
const SYNONYMS: Record<string, RegExp> = {
  invoice_number: /^(invoice|inv|bill|document|doc)[\s_.-]*(no|num|number|#|id|ref|reference)?\.?$|^invoice$|^reference$/i,
  invoice_date: /^(invoice|inv|bill|document|doc|posting|transaction)?[\s_.-]*date$/i,
  supplier_name: /^(supplier|vendor|seller|payee|creditor)([\s_.-]*(name))?$/i,
  customer_name: /^(customer|client|buyer|bill[\s_.-]*to|debtor)([\s_.-]*(name))?$/i,
  subtotal: /^(sub[\s_.-]*total|net|net[\s_.-]*amount|amount[\s_.-]*excl(\.|uding)?[\s_.-]*(tax|vat)?)$/i,
  tax: /^(tax|vat|gst|sales[\s_.-]*tax|tax[\s_.-]*amount|vat[\s_.-]*amount)$/i,
  total: /^(total|gross|grand[\s_.-]*total|amount|invoice[\s_.-]*(total|amount)|total[\s_.-]*amount|amount[\s_.-]*due)$/i,
  currency: /^(currency|ccy|cur)$/i,
};

export interface LedgerRecord {
  source_index: number;
  source_sheet: string;
  source_row: number;
  invoice_number: string | null;
  invoice_date: string | null;
  supplier_name: string | null;
  customer_name: string | null;
  subtotal: string | null;
  tax: string | null;
  total: string | null;
  currency: string | null;
  field_evidence: Record<string, { sheet: string; cell: string; raw: unknown }>;
  uncertain_fields: string[];
  missing_fields: string[];
}

export function mapColumns(headers: string[]): Partial<Record<keyof typeof SYNONYMS, string>> {
  const mapping: Partial<Record<string, string>> = {};
  for (const field of Object.keys(SYNONYMS)) {
    const match = headers.find((h) => SYNONYMS[field].test(h.trim()) && !Object.values(mapping).includes(h));
    if (match) mapping[field] = match;
  }
  return mapping;
}

export function sheetsToLedger(sheets: EngineSheet[]): { records: LedgerRecord[]; unmappedSheets: string[] } {
  const records: LedgerRecord[] = [];
  const unmappedSheets: string[] = [];
  for (const sheet of sheets) {
    const mapping = mapColumns(sheet.columns.map((c) => c.header));
    if (!mapping.invoice_number || !mapping.total) {
      unmappedSheets.push(sheet.sheet_name);
      continue;
    }
    for (const row of sheet.rows) {
      const cell = (field: string) => (mapping[field as keyof typeof mapping] ? row.cells[mapping[field as keyof typeof mapping]!] : undefined);
      const str = (field: string) => {
        const c = cell(field);
        return c && c.type !== "empty" && c.normalized !== null ? String(c.normalized).trim() : null;
      };
      const invoice_number = str("invoice_number");
      const totalCell = cell("total");
      if (!invoice_number && (!totalCell || totalCell.type === "empty")) continue;

      const uncertain: string[] = [];
      const money = (field: string) => {
        const c = cell(field);
        if (!c || c.type === "empty") return null;
        const d = toDecimal(c.normalized);
        if (!d) uncertain.push(field);
        return d ? d.toFixed(4) : null;
      };
      const dateCell = cell("invoice_date");
      const invoice_date = dateCell?.type === "date" ? String(dateCell.normalized) : null;
      if (dateCell && dateCell.type !== "empty" && !invoice_date) uncertain.push("invoice_date"); // ambiguous date kept raw
      const rawCurrency = str("currency");
      const currency = normalizeCurrency(rawCurrency);
      if (rawCurrency && !currency) uncertain.push("currency");

      const evidence: LedgerRecord["field_evidence"] = {};
      for (const field of Object.keys(mapping)) {
        const c = cell(field);
        if (c && c.type !== "empty") evidence[field] = { sheet: sheet.sheet_name, cell: c.ref, raw: c.raw };
      }
      const rec: LedgerRecord = {
        source_index: records.length,
        source_sheet: sheet.sheet_name,
        source_row: row.row_number,
        invoice_number,
        invoice_date,
        supplier_name: str("supplier_name"),
        customer_name: str("customer_name"),
        subtotal: money("subtotal"),
        tax: money("tax"),
        total: money("total"),
        currency,
        field_evidence: evidence,
        uncertain_fields: uncertain,
        missing_fields: [],
      };
      rec.missing_fields = (["invoice_number", "invoice_date", "supplier_name", "total", "currency"] as const).filter((f) => rec[f] === null);
      records.push(rec);
    }
  }
  return { records, unmappedSheets };
}
