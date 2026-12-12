import { z } from "zod";

/** Field names that carry confidence/evidence in the extraction schema. */
export const INVOICE_FIELDS = [
  "invoice_number",
  "invoice_date",
  "supplier_name",
  "customer_name",
  "subtotal",
  "tax",
  "total",
  "currency",
] as const;
export type InvoiceField = (typeof INVOICE_FIELDS)[number];

export const REQUIRED_FIELDS: InvoiceField[] = ["invoice_number", "invoice_date", "supplier_name", "total", "currency"];

const money = z.number().finite().nullable();

const evidence = z.object({
  field: z.string(),
  page: z.number().int().positive().nullable(),
  text: z.string().max(500).nullable(),
  confidence: z.number().min(0).max(1),
});

export const extractedLineItemSchema = z.object({
  description: z.string().nullable(),
  quantity: z.number().finite().nullable(),
  unit_price: money,
  amount: money,
  source_page: z.number().int().positive().nullable(),
});

export const extractedInvoiceSchema = z.object({
  invoice_number: z.string().nullable(),
  invoice_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "invoice_date must be ISO YYYY-MM-DD")
    .nullable(),
  supplier_name: z.string().nullable(),
  customer_name: z.string().nullable(),
  subtotal: money,
  tax: money,
  discount: money,
  shipping: money,
  other_charges: money,
  total: money,
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/, "currency must be an ISO 4217 code")
    .nullable(),
  line_items: z.array(extractedLineItemSchema),
  source_pages: z.array(z.number().int().positive()),
  evidence: z.array(evidence),
  missing_fields: z.array(z.string()),
  uncertain_fields: z.array(z.string()),
  conflicts: z.array(z.object({ field: z.string(), values: z.array(z.string()), note: z.string().nullable() })),
});

export const extractionResultSchema = z.object({
  invoices: z.array(extractedInvoiceSchema),
});

export type ExtractedInvoice = z.infer<typeof extractedInvoiceSchema>;
export type ExtractedLineItem = z.infer<typeof extractedLineItemSchema>;
export type ExtractionResult = z.infer<typeof extractionResultSchema>;

/**
 * Gemini responseSchema (OpenAPI 3.0 subset). Kept in sync with the Zod schema above,
 * which remains the source of truth: every model response is re-validated with Zod.
 */
const nullableNumber = { type: "NUMBER", nullable: true } as const;
const nullableString = { type: "STRING", nullable: true } as const;

export const geminiResponseSchema = {
  type: "OBJECT",
  properties: {
    invoices: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          invoice_number: nullableString,
          invoice_date: { ...nullableString, description: "ISO date YYYY-MM-DD, null if absent or ambiguous" },
          supplier_name: nullableString,
          customer_name: nullableString,
          subtotal: nullableNumber,
          tax: nullableNumber,
          discount: nullableNumber,
          shipping: nullableNumber,
          other_charges: nullableNumber,
          total: nullableNumber,
          currency: { ...nullableString, description: "ISO 4217 code only if explicitly shown; otherwise null" },
          line_items: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                description: nullableString,
                quantity: nullableNumber,
                unit_price: nullableNumber,
                amount: nullableNumber,
                source_page: { type: "INTEGER", nullable: true },
              },
              required: ["description", "quantity", "unit_price", "amount", "source_page"],
            },
          },
          source_pages: { type: "ARRAY", items: { type: "INTEGER" } },
          evidence: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                field: { type: "STRING" },
                page: { type: "INTEGER", nullable: true },
                text: nullableString,
                confidence: { type: "NUMBER" },
              },
              required: ["field", "page", "text", "confidence"],
            },
          },
          missing_fields: { type: "ARRAY", items: { type: "STRING" } },
          uncertain_fields: { type: "ARRAY", items: { type: "STRING" } },
          conflicts: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                field: { type: "STRING" },
                values: { type: "ARRAY", items: { type: "STRING" } },
                note: nullableString,
              },
              required: ["field", "values", "note"],
            },
          },
        },
        required: [
          "invoice_number", "invoice_date", "supplier_name", "customer_name", "subtotal", "tax", "discount",
          "shipping", "other_charges", "total", "currency", "line_items", "source_pages", "evidence",
          "missing_fields", "uncertain_fields", "conflicts",
        ],
      },
    },
  },
  required: ["invoices"],
} as const;
