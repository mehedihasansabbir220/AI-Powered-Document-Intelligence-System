/** Magic-byte detection at upload time (the engine re-validates in DOCUMENT_VALIDATION). */
export type FileKind = "pdf" | "image" | "spreadsheet" | "csv";

export interface Detected {
  kind: FileKind;
  mime: string;
  ext: string;
}

const startsWith = (buf: Buffer, sig: number[]) => sig.every((b, i) => buf[i] === b);

export function detectFileType(buf: Buffer, filename: string): Detected | null {
  const ext = filename.toLowerCase().match(/\.[a-z0-9]+$/)?.[0] ?? "";
  if (buf.subarray(0, 5).toString("latin1") === "%PDF-") return { kind: "pdf", mime: "application/pdf", ext: ".pdf" };
  if (startsWith(buf, [0xff, 0xd8, 0xff])) return { kind: "image", mime: "image/jpeg", ext: ext === ".jpeg" ? ".jpeg" : ".jpg" };
  if (startsWith(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { kind: "image", mime: "image/png", ext: ".png" };
  if (startsWith(buf, [0x49, 0x49, 0x2a, 0x00]) || startsWith(buf, [0x4d, 0x4d, 0x00, 0x2a])) return { kind: "image", mime: "image/tiff", ext: ext === ".tif" ? ".tif" : ".tiff" };
  if (startsWith(buf, [0x50, 0x4b, 0x03, 0x04])) {
    // ZIP container: accept only when it is an OOXML workbook.
    const head = buf.subarray(0, Math.min(buf.length, 64 * 1024)).toString("latin1");
    if (ext === ".xlsx" && (head.includes("[Content_Types].xml") || head.includes("xl/"))) {
      return { kind: "spreadsheet", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ext: ".xlsx" };
    }
    return null;
  }
  if (startsWith(buf, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
    return ext === ".xls" ? { kind: "spreadsheet", mime: "application/vnd.ms-excel", ext: ".xls" } : null;
  }
  if (ext === ".csv" && looksLikeText(buf)) return { kind: "csv", mime: "text/csv", ext: ".csv" };
  return null;
}

function looksLikeText(buf: Buffer): boolean {
  const sample = buf.subarray(0, 8192);
  if (sample.length === 0 || sample.includes(0)) return false;
  const text = sample.toString("utf8");
  const lines = text.split(/\r?\n/).filter((l) => l.trim()).slice(0, 5);
  return lines.length > 0 && [",", ";", "\t", "|"].some((d) => lines.every((l) => l.includes(d)));
}
