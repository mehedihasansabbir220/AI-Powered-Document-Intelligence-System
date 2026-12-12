export type DocumentStatus =
  | "uploaded"
  | "queued"
  | "processing"
  | "completed"
  | "needs_review"
  | "failed";

export type SupportedDocumentMime =
  | "application/pdf"
  | "image/jpeg"
  | "image/png"
  | "image/tiff"
  | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  | "application/vnd.ms-excel"
  | "text/csv";
