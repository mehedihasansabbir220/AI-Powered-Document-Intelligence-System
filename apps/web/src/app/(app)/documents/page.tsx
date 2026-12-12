"use client";
import Link from "next/link";
import { useState } from "react";
import { Card, Empty, ErrorNote, Loading, PageHeader, Pagination, ProgressBar, StatusBadge } from "@/components/ui";
import { useApi } from "@/lib/api";
import { bytes, dateTime, pct } from "@/lib/format";

interface Doc { id: string; original_filename: string; file_kind: string; size_bytes: number; status: string; current_stage: string | null; page_count: number | null; progress_percent: string; invoice_count: number; open_errors: number; created_at: string }
interface List { data: Doc[]; pagination: { page: number; total: number; total_pages: number } }

export default function DocumentsPage() {
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState("");
  const [kind, setKind] = useState("");
  const [q, setQ] = useState("");
  const qs = new URLSearchParams({ page: String(page), page_size: "20", ...(status && { status }), ...(kind && { kind }), ...(q && { q }) });
  const { data, error, loading } = useApi<List>(`/api/documents?${qs}`, { pollMs: 5000 });
  return (
    <>
      <PageHeader title="Documents" description={data ? `${data.pagination.total} document(s)` : undefined} actions={<Link className="btn-primary" href="/upload">Upload</Link>} />
      <Card>
        <div className="mb-4 flex flex-wrap gap-2">
          <input className="input max-w-xs" placeholder="Filter by filename" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} />
          <select className="input max-w-[12rem]" value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
            <option value="">All statuses</option>
            {["uploaded", "queued", "processing", "completed", "needs_review", "failed", "rate_limited"].map((s) => <option key={s} value={s}>{s.replace(/_/g, " ")}</option>)}
          </select>
          <select className="input max-w-[12rem]" value={kind} onChange={(e) => { setKind(e.target.value); setPage(1); }}>
            <option value="">All types</option>
            {["pdf", "image", "spreadsheet", "csv"].map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </div>
        <ErrorNote error={error} />
        {loading && !data ? <Loading /> : data && data.data.length === 0 ? <Empty>No documents match.</Empty> : data && (
          <>
            <div className="overflow-x-auto">
              <table className="table">
                <thead><tr><th>File</th><th>Type</th><th>Pages</th><th>Status</th><th className="w-36">Progress</th><th>Invoices</th><th>Open errors</th><th>Uploaded</th></tr></thead>
                <tbody>
                  {data.data.map((d) => (
                    <tr key={d.id} className="hover:bg-slate-50">
                      <td><Link className="font-medium text-brand-700 hover:underline" href={`/documents/${d.id}`}>{d.original_filename}</Link><div className="text-xs text-slate-400">{bytes(d.size_bytes)}</div></td>
                      <td>{d.file_kind}</td>
                      <td>{d.page_count ?? "—"}</td>
                      <td><StatusBadge status={d.status} />{d.current_stage && ["processing", "queued"].includes(d.status) && <div className="mt-1 text-xs text-slate-400">{d.current_stage.replace(/_/g, " ").toLowerCase()}</div>}</td>
                      <td><ProgressBar value={pct(d.progress_percent)} tone={d.status === "failed" ? "red" : d.status === "rate_limited" ? "amber" : "brand"} /></td>
                      <td>{d.invoice_count}</td>
                      <td className={d.open_errors ? "font-medium text-red-600" : "text-slate-400"}>{d.open_errors}</td>
                      <td className="text-slate-500">{dateTime(d.created_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pagination page={page} totalPages={data.pagination.total_pages} onPage={setPage} />
          </>
        )}
      </Card>
    </>
  );
}
