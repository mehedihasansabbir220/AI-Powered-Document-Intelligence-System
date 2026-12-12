/**
 * Deterministic interpretation of natural-language search queries into structured
 * filters. The remaining free text is used for semantic (pgvector) ranking.
 * Example: "Find invoices from ABC Technologies where the total is above 5000 dollars"
 *   -> { supplier: "ABC Technologies", minTotal: 5000, currency: "USD" }
 */
export interface ParsedQuery {
  text: string;
  supplier?: string;
  customer?: string;
  invoiceNumber?: string;
  minTotal?: number;
  maxTotal?: number;
  currency?: string;
  dateFrom?: string;
  dateTo?: string;
  status?: string;
}

const CURRENCY_WORDS: Record<string, string> = {
  dollar: "USD", dollars: "USD", usd: "USD", "$": "USD",
  euro: "EUR", euros: "EUR", eur: "EUR", "€": "EUR",
  pound: "GBP", pounds: "GBP", gbp: "GBP", "£": "GBP",
  rupee: "INR", rupees: "INR", inr: "INR",
  taka: "BDT", bdt: "BDT", yen: "JPY", jpy: "JPY",
};

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

function amount(raw: string, suffix?: string): number {
  let n = Number(raw.replace(/,/g, ""));
  if (suffix && /^k$/i.test(suffix)) n *= 1_000;
  if (suffix && /^(m|million)$/i.test(suffix)) n *= 1_000_000;
  return n;
}

export function parseNaturalQuery(input: string): ParsedQuery {
  let q = ` ${input.trim()} `;
  const out: ParsedQuery = { text: "" };
  const take = (re: RegExp, fn: (m: RegExpMatchArray) => void) => {
    const m = q.match(re);
    if (m) {
      fn(m);
      q = q.replace(m[0], " ");
    }
  };

  const currencyAlt = Object.keys(CURRENCY_WORDS).filter((w) => /^[a-z]+$/.test(w)).join("|");
  const num = String.raw`([$€£]?\s?\d[\d,]*(?:\.\d+)?)\s*(k\b|m\b|million\b)?\s*(${currencyAlt})?\b`;
  const cur = (w?: string) => (w ? CURRENCY_WORDS[w.toLowerCase()] : undefined);

  take(new RegExp(String.raw`\b(?:between)\s+${num}\s+and\s+${num}`, "i"), (m) => {
    out.minTotal = amount(m[1].replace(/[$€£\s]/g, ""), m[2]);
    out.maxTotal = amount(m[4].replace(/[$€£\s]/g, ""), m[5]);
    out.currency = cur(m[6]) ?? cur(m[3]) ?? cur(m[1][0]) ?? out.currency;
  });
  take(new RegExp(String.raw`\b(?:above|over|greater than|more than|exceeding|at least|>=?)\s+${num}`, "i"), (m) => {
    out.minTotal = amount(m[1].replace(/[$€£\s]/g, ""), m[2]);
    out.currency = cur(m[3]) ?? cur(m[1][0]) ?? out.currency;
  });
  take(new RegExp(String.raw`\b(?:below|under|less than|at most|<=?)\s+${num}`, "i"), (m) => {
    out.maxTotal = amount(m[1].replace(/[$€£\s]/g, ""), m[2]);
    out.currency = cur(m[3]) ?? cur(m[1][0]) ?? out.currency;
  });
  take(/\b(?:invoice\s*(?:number|no\.?|#)\s*|#)([A-Z0-9][A-Z0-9\-/]{2,})/i, (m) => (out.invoiceNumber = m[1]));
  take(/\b(?:in|currency)\s+(USD|EUR|GBP|INR|BDT|JPY|AUD|CAD|SGD|AED)\b/i, (m) => (out.currency = m[1].toUpperCase()));
  take(/\b(?:between|from)\s+(\d{4}-\d{2}-\d{2})\s+(?:and|to)\s+(\d{4}-\d{2}-\d{2})/i, (m) => {
    out.dateFrom = m[1];
    out.dateTo = m[2];
  });
  take(/\b(?:after|since)\s+(\d{4}-\d{2}-\d{2})/i, (m) => (out.dateFrom = m[1]));
  take(/\bbefore\s+(\d{4}-\d{2}-\d{2})/i, (m) => (out.dateTo = m[1]));
  take(new RegExp(String.raw`\bin\s+(${MONTHS.join("|")})\s+(\d{4})`, "i"), (m) => {
    const month = MONTHS.indexOf(m[1].toLowerCase()) + 1;
    const year = Number(m[2]);
    const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
    out.dateFrom = `${year}-${String(month).padStart(2, "0")}-01`;
    out.dateTo = `${year}-${String(month).padStart(2, "0")}-${last}`;
  });
  take(/\b(?:needing|needs|requiring|requires)\s+review\b/i, () => (out.status = "needs_review"));
  take(/\b(?:to|for|billed to)\s+customer\s+([A-Z][\w&.\- ]+?)(?=\s+(?:where|with|in|above|over|below|under|after|before|between|and)\b|\s*$)/i, (m) => (out.customer = m[1].trim()));
  take(/\b(?:from|by|supplier|vendor)\s+([A-Z][\w&.\-]*(?:\s+[A-Z][\w&.\-]*)*)(?=\s|$)/, (m) => (out.supplier = m[1].trim()));

  out.text = q
    .replace(/\b(find|show|list|get|all|me|the|invoices?|documents?|where|with|whose|total|amount|is|are|of|and|that)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  return out;
}
