import Decimal from "decimal.js";

const LEGAL_SUFFIXES =
  /\b(incorporated|inc|corp|corporation|co|company|ltd|limited|llc|plc|gmbh|ag|sa|sarl|bv|pvt|private|pte|llp|lp)\b\.?/g;

/** Supplier identity used for duplicate detection and matching. */
export function normalizeSupplier(name: string | null | undefined): string | null {
  if (!name) return null;
  const n = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(LEGAL_SUFFIXES, " ")
    .replace(/\s+/g, " ")
    .trim();
  return n || null;
}

/** Invoice number identity: case/whitespace/punctuation-insensitive, keeps leading zeros. */
export function normalizeInvoiceNumber(value: string | null | undefined): string | null {
  if (!value) return null;
  const n = value
    .toUpperCase()
    .replace(/^(INVOICE|INV)?\s*(NO\.?|NUMBER|#)\s*[:.]?\s*/i, "")
    .replace(/[^A-Z0-9]/g, "");
  return n || null;
}

export function toDecimal(value: unknown): Decimal | null {
  if (value === null || value === undefined || value === "") return null;
  try {
    const d = new Decimal(typeof value === "number" ? value.toString() : String(value));
    return d.isFinite() ? d : null;
  } catch {
    return null;
  }
}

export function normalizeCurrency(value: string | null | undefined): string | null {
  if (!value) return null;
  const v = value.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(v) ? v : null;
}
