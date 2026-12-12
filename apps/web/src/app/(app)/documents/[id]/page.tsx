"use client";
import Link from "next/link";
import { use, useState } from "react";
import { Badge, Card, Empty, ErrorNote, Loading, PageHeader, ProgressBar, StatusBadge } from "@/components/ui";
import { DocumentPreview } from "@/components/DocumentPreview";
import { api, useApi } from "@/lib/api";
import { bytes, dateTime, money, pct } from "@/lib/format";

interface Detail {
  document: { id: string; original_filename: string; mime_type: string; file_kind: string; size_bytes: number; status: string; page_count: number | null; pages_completed: number; pages_failed: number; error_message: string | null; created_at: string; processed_at: string | null; metadata: Record<string, unknown> };
  page_stats: { status: string; extraction_method: string | null; pages: number; avg_ocr_confidence: string | null }[];
  sheets: { sheet_name: string; header_row: number | null; row_count: number; columns: { header: string; letter: string }[] }[];
  history: { event_type: string; stage: string | null; message: string; created_at: string; actor: string | null }[];
}
interface Status { status: string; current_stage: string | null; progress_percent: number; stages: { id: string; stage: string; status: string; attempts: number; progress_percent: string; error_message: string | null; checkpoint: { message?: string } }[] }
interface Results {
  invoices: { id: string; source_kind: string; invoice_number: string | null; supplier_name: string | null; invoice_date: string | null; total: string | null; currency: string | null; review_status: string; source_pages: number[]; source_sheet: string | null; source_row: number | null; validation_errors: { severity: string; is_resolved: boolean }[] }[];
  comparisons: { id: string; comparison_type: string; outcome: string; discrepancy_count: number; other_document_id: string; other_filename: string; triggered_by: string; created_at: string }[];
}

export default function DocumentDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const detail = useApi<Detail>(`/api/documents/${id}`, { pollMs: 5000 });
  const status = useApi<Status>(`/api/documents/${id}/status`, { pollMs: 2000 });
  const results = useApi<Results>(`/api/documents/${id}/results`, { pollMs: 5000 });
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<Error | null>(null);

  async function reprocess(mode: "resume" | "full") {
    setBusy(true);
    setActionError(null);
    try {
      await api(`/api/documents/${id}/reprocess`, { method: "POST", body: JSON.stringify({ mode }) });
      await Promise.all([status.reload(), detail.reload()]);
    } catch (e) {
      setActionError(e as Error);
    } finally {
      setBusy(false);
    }
  }

  if (detail.loading && !detail.data) return <Loading />;
  if (detail.error) return <ErrorNote error={detail.error} />;
  const d = detail.data!.document;
  const s = status.data;
  const running = s && ["queued", "processing"].includes(s.status);
  const shownLedger = (results.data?.invoices ?? []).filter((i) => i.source_kind === "ledger_row").slice(0, 200);
  const docInvoices = (results.data?.invoices ?? []).filter((i) => i.source_kind === "document");
  return (
    <>
      <PageHeader
        title={d.original_filename}
        description={`${d.file_kind.toUpperCase()} · ${bytes(d.size_bytes)} · uploaded ${dateTime(d.created_at)}${d.page_count ? ` · ${d.page_count} ${d.file_kind === "spreadsheet" || d.file_kind === "csv" ? "sheet(s)" : "page(s)"}` : ""}`}
        actions={
          <>
            <a className="btn-secondary" href={`/api/documents/${id}/file?download=1`}>Download</a>
            <button className="btn-secondary" disabled={busy || !!running} onClick={() => reprocess("resume")} title="Reuse parsed pages and saved AI checkpoints">Resume / retry</button>
            <button className="btn-secondary" disabled={busy || !!running} onClick={() => reprocess("full")}>Full reprocess</button>
          </>
        }
      />
      <div className="space-y-6">
        <ErrorNote error={actionError} />
        {s && (
          <Card title="Processing" actions={<StatusBadge status={s.status} />}>
            <ProgressBar value={pct(s.progress_percent)} tone={s.status === "failed" ? "red" : s.status === "rate_limited" ? "amber" : "brand"} />
            {d.error_message && <p className={`mt-3 text-sm ${s.status === "rate_limited" ? "text-amber-700" : "text-red-600"}`}>{d.error_message}</p>}
            <div className="mt-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {s.stages.map((st) => (
                <div key={st.id} className="rounded-md border border-slate-100 p-2 text-xs">
                  <div className="flex items-center justify-between"><span className="font-medium">{st.stage.replace(/_/g, " ")}</span><StatusBadge status={st.status} /></div>
                  {st.checkpoint?.message && <p className="mt-1 text-slate-500">{st.checkpoint.message}</p>}
                  {st.error_message && <p className="mt-1 text-red-600">{st.error_message}</p>}
                  {st.attempts > 1 && <p className="mt-1 text-slate-400">{st.attempts} attempts</p>}
                </div>
              ))}
            </div>
            {d.page_count && (d.file_kind === "pdf" || d.file_kind === "image") && (
              <p className="mt-3 text-xs text-slate-500">{d.pages_completed} of {d.page_count} pages extracted{d.pages_failed ? `, ${d.pages_failed} failed (isolated; the rest of the document continues)` : ""}.</p>
            )}
          </Card>
        )}

        <div className="grid gap-6 lg:grid-cols-2">
          <Card title="Extracted invoices">
            {docInvoices.length === 0 && shownLedger.length === 0 ? <Empty>No invoices extracted yet.</Empty> : (
              <table className="table">
                <thead><tr><th>Invoice</th><th>Supplier</th><th>Date</th><th className="text-right">Total</th><th>Review</th><th>Source</th></tr></thead>
                <tbody>
                  {[...docInvoices, ...shownLedger].map((inv) => {
                    const open = inv.validation_errors.filter((e) => !e.is_resolved && e.severity === "error").length;
                    return (
                      <tr key={inv.id}>
                        <td><Link className="font-medium text-brand-700 hover:underline" href={`/invoices/${inv.id}`}>{inv.invoice_number ?? "(missing)"}</Link>{open > 0 && <div><Badge tone="red">{open} error(s)</Badge></div>}</td>
                        <td>{inv.supplier_name ?? "—"}</td>
                        <td>{inv.invoice_date ?? "—"}</td>
                        <td className="text-right font-mono">{money(inv.total, inv.currency)}</td>
                        <td><StatusBadge status={inv.review_status} /></td>
                        <td className="text-xs text-slate-500">{inv.source_sheet ? `${inv.source_sheet} row ${inv.source_row}` : inv.source_pages.length ? `p. ${inv.source_pages.join(", ")}` : "—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </Card>
          <Card title="Preview">
            <DocumentPreview documentId={id} fileKind={d.file_kind} mimeType={d.mime_type} />
          </Card>
        </div>

        <div className="grid gap-6 lg:grid-cols-2">
          <Card title="Extraction summary">
            {detail.data!.page_stats.length > 0 && (
              <table className="table">
                <thead><tr><th>Page status</th><th>Method</th><th>Pages</th><th>Avg OCR confidence</th></tr></thead>
                <tbody>{detail.data!.page_stats.map((p, i) => <tr key={i}><td><StatusBadge status={p.status} /></td><td>{p.extraction_method ?? "—"}</td><td>{p.pages}</td><td>{p.avg_ocr_confidence ? `${(Number(p.avg_ocr_confidence) * 100).toFixed(1)}%` : "—"}</td></tr>)}</tbody>
              </table>
            )}
            {detail.data!.sheets.length > 0 && (
              <table className="table">
                <thead><tr><th>Sheet</th><th>Header row</th><th>Rows</th><th>Columns</th></tr></thead>
                <tbody>{detail.data!.sheets.map((sh) => <tr key={sh.sheet_name}><td className="font-medium">{sh.sheet_name}</td><td>{sh.header_row ?? "none"}</td><td>{sh.row_count}</td><td className="text-xs text-slate-500">{sh.columns.map((c) => `${c.letter}: ${c.header}`).join(", ")}</td></tr>)}</tbody>
              </table>
            )}
            {Array.isArray(d.metadata.unmapped_sheets) && (d.metadata.unmapped_sheets as string[]).length > 0 && (
              <p className="mt-2 text-xs text-amber-700">Sheets without recognisable invoice columns: {(d.metadata.unmapped_sheets as string[]).join(", ")}</p>
            )}
          </Card>
          <Card title="Cross-document verification" actions={<Link className="text-xs text-brand-600" href={`/compare?left=${id}`}>Compare with…</Link>}>
            {!results.data?.comparisons.length ? <p className="text-sm text-slate-500">No comparisons yet. Documents sharing invoice numbers are compared automatically.</p> : (
              <ul className="space-y-2 text-sm">
                {results.data.comparisons.map((c) => (
                  <li key={c.id} className="flex items-center justify-between gap-2">
                    <Link className="text-brand-700 hover:underline" href={`/compare/${c.id}`}>vs {c.other_filename}</Link>
                    <span className="flex items-center gap-2"><Badge>{c.comparison_type.replace("_", " vs ")}</Badge><StatusBadge status={c.outcome} />{c.discrepancy_count > 0 && <span className="text-xs text-red-600">{c.discrepancy_count} diff</span>}</span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>

        <Card title="Processing history (audit log)">
          <ul className="max-h-80 space-y-1.5 overflow-y-auto text-xs">
            {detail.data!.history.map((h, i) => (
              <li key={i} className="flex gap-3"><span className="w-36 shrink-0 text-slate-400">{dateTime(h.created_at)}</span><span className="w-44 shrink-0 font-mono text-slate-500">{h.event_type}</span><span>{h.message}{h.actor ? ` — ${h.actor}` : ""}</span></li>
            ))}
          </ul>
        </Card>
      </div>
    </>
  );
}
