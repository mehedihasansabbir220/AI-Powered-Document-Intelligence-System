import type { ExtractionResult } from "./schema";

export interface ExtractionPage {
  page_number: number;
  text: string;
  tables?: unknown[];
}

export interface ExtractionOutput {
  result: ExtractionResult;
  rawResponse: unknown;
  model: string;
  promptVersion: string;
  attempts: number;
}

/** Provider abstraction: business logic depends on this interface, never on a vendor SDK. */
export interface InvoiceExtractionProvider {
  readonly name: string;
  readonly model: string;
  extractInvoices(pages: ExtractionPage[], signal?: AbortSignal): Promise<ExtractionOutput>;
}
