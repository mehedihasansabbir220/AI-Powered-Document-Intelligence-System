"use client";
import { useState } from "react";
import { useApi } from "@/lib/api";

interface Pages { kind: "pages"; page_count: number; pages: { page_number: number; status: string; extraction_method: string | null; text_content: string | null; ocr_confidence: string | null }[] }
interface Sheets { kind: "sheets"; sheets: { sheet_name: string; header_row: number | null; columns: { header: string; letter: string }[]; rows: { row_number: number; cells: Record<string, { raw: unknown; ref: string }> }[] | null }[] }

/** Original file (PDF/image) side by side with extracted text, or a sheet grid for spreadsheets. */
export function DocumentPreview({ documentId, fileKind, mimeType, page }: { documentId: string; fileKind: string; mimeType: string; page?: number }) {
  const [tab, setTab] = useState<"original" | "text">(fileKind === "spreadsheet" || fileKind === "csv" ? "text" : "original");
  const [from, setFrom] = useState(page ?? 1);
  const extracted = useApi<Pages | Sheets>(tab === "text" ? `/api/documents/${documentId}/pages?from=${from}&limit=3` : null);
  const fileUrl = `/api/documents/${documentId}/file${page ? `#page=${page}` : ""}`;
  const browserCanShow = fileKind === "pdf" || (fileKind === "image" && mimeType !== "image/tiff");
  return (
    <div>
      <div className="mb-3 flex gap-2 text-sm">
        {fileKind !== "spreadsheet" && fileKind !== "csv" && <button className={tab === "original" ? "btn-primary" : "btn-secondary"} onClick={() => setTab("original")}>Original</button>}
        <button className={tab === "text" ? "btn-primary" : "btn-secondary"} onClick={() => setTab("text")}>{fileKind === "spreadsheet" || fileKind === "csv" ? "Sheets" : "Extracted text"}</button>
      </div>
      {tab === "original" && (browserCanShow ? (
        fileKind === "pdf"
          ? <iframe title="document preview" src={fileUrl} className="h-[600px] w-full rounded border border-slate-200" />
          // eslint-disable-next-line @next/next/no-img-element
          : <img alt="document preview" src={fileUrl} className="max-h-[600px] w-full rounded border border-slate-200 object-contain" />
      ) : <p className="text-sm text-slate-500">TIFF files cannot be previewed in most browsers. Use “Extracted text” or download the file.</p>)}
      {tab === "text" && extracted.data?.kind === "pages" && (
        <div className="space-y-3">
          {extracted.data.pages.map((p) => (
            <div key={p.page_number} className="rounded border border-slate-200">
              <div className="flex justify-between border-b border-slate-100 bg-slate-50 px-2 py-1 text-xs text-slate-500">
                <span>Page {p.page_number} · {p.extraction_method ?? p.status}</span>
                {p.ocr_confidence && <span>OCR confidence {(Number(p.ocr_confidence) * 100).toFixed(1)}%</span>}
              </div>
              <pre className="max-h-72 overflow-auto whitespace-pre-wrap p-2 font-mono text-xs">{p.text_content || "(no text)"}</pre>
            </div>
          ))}
          <div className="flex justify-between text-sm">
            <button className="btn-secondary" disabled={from <= 1} onClick={() => setFrom(Math.max(1, from - 3))}>Previous</button>
            <span className="text-slate-500">Pages {from}–{Math.min(from + 2, extracted.data.page_count ?? from)} of {extracted.data.page_count}</span>
            <button className="btn-secondary" disabled={from + 3 > (extracted.data.page_count ?? 0)} onClick={() => setFrom(from + 3)}>Next</button>
          </div>
        </div>
      )}
      {tab === "text" && extracted.data?.kind === "sheets" && (
        <div className="space-y-4">
          {extracted.data.sheets.map((s) => (
            <div key={s.sheet_name}>
              <p className="mb-1 text-xs font-semibold text-slate-600">{s.sheet_name}{s.header_row ? ` · header row ${s.header_row}` : ""}</p>
              <div className="max-h-96 overflow-auto rounded border border-slate-200">
                <table className="table text-xs">
                  <thead><tr><th>Row</th>{s.columns.map((c) => <th key={c.letter}>{c.letter}: {c.header}</th>)}</tr></thead>
                  <tbody>{(s.rows ?? []).map((r) => <tr key={r.row_number}><td className="text-slate-400">{r.row_number}</td>{s.columns.map((c) => <td key={c.letter}>{String(r.cells?.[c.header]?.raw ?? "")}</td>)}</tr>)}</tbody>
                </table>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
