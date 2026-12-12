"use client";
import Link from "next/link";
import { useState } from "react";
import { Badge, Card, Empty, ErrorNote, PageHeader, StatusBadge } from "@/components/ui";
import { api } from "@/lib/api";
import { money } from "@/lib/format";

interface Result {
  interpreted: { text: string; filters: Record<string, string | number | undefined> };
  semantic_available: boolean;
  invoices: { invoice_id: string; document_id: string; filename: string; invoice_number: string | null; supplier_name: string | null; customer_name: string | null; invoice_date: string | null; total: string | null; currency: string | null; review_status: string; source: { pages: number[]; sheet: string | null; row: number | null }; score: number; match: string }[];
  passages: { document_id: string; filename: string; page_number: number | null; sheet_name: string | null; snippet: string; score: number; match: string }[];
}

export default function SearchPage() {
  const [q, setQ] = useState("");
  const [mode, setMode] = useState("hybrid");
  const [adv, setAdv] = useState({ supplier: "", currency: "", min_total: "", max_total: "", date_from: "", date_to: "", status: "" });
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);

  async function run(e?: React.FormEvent) {
    e?.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ mode, ...(q && { q }), ...Object.fromEntries(Object.entries(adv).filter(([, v]) => v)) });
      setResult(await api<Result>(`/api/search?${qs}`));
    } catch (err) {
      setError(err as Error);
    } finally {
      setBusy(false);
    }
  }
  const filters = result ? Object.entries(result.interpreted.filters).filter(([, v]) => v !== undefined && v !== null && v !== "") : [];
  return (
    <>
      <PageHeader title="Search" description="Keyword (PostgreSQL full-text) and semantic (pgvector + local embedding model) search, combined with structured filters." />
      <div className="space-y-6">
        <Card>
          <form onSubmit={run} className="space-y-3">
            <div className="flex flex-col gap-2 md:flex-row">
              <input className="input flex-1" placeholder='e.g. "Find invoices from ABC Technologies where the total is above 5000 dollars"' value={q} onChange={(e) => setQ(e.target.value)} />
              <select className="input md:max-w-[10rem]" value={mode} onChange={(e) => setMode(e.target.value)}>
                <option value="hybrid">Hybrid</option><option value="keyword">Keyword</option><option value="semantic">Semantic</option>
              </select>
              <button className="btn-primary" disabled={busy}>{busy ? "Searching…" : "Search"}</button>
            </div>
            <div className="grid grid-cols-2 gap-2 md:grid-cols-7">
              <input className="input" placeholder="Supplier" value={adv.supplier} onChange={(e) => setAdv({ ...adv, supplier: e.target.value })} />
              <input className="input" placeholder="Currency" maxLength={3} value={adv.currency} onChange={(e) => setAdv({ ...adv, currency: e.target.value })} />
              <input className="input" placeholder="Min total" inputMode="decimal" value={adv.min_total} onChange={(e) => setAdv({ ...adv, min_total: e.target.value })} />
              <input className="input" placeholder="Max total" inputMode="decimal" value={adv.max_total} onChange={(e) => setAdv({ ...adv, max_total: e.target.value })} />
              <input className="input" type="date" title="Date from" value={adv.date_from} onChange={(e) => setAdv({ ...adv, date_from: e.target.value })} />
              <input className="input" type="date" title="Date to" value={adv.date_to} onChange={(e) => setAdv({ ...adv, date_to: e.target.value })} />
              <select className="input" value={adv.status} onChange={(e) => setAdv({ ...adv, status: e.target.value })}>
                <option value="">Any status</option>{["needs_review", "auto_approved", "corrected", "approved", "rejected"].map((s) => <option key={s} value={s}>{s.replace(/_/g, " ")}</option>)}
              </select>
            </div>
          </form>
        </Card>
        <ErrorNote error={error} />
        {result && (
          <>
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
              <span>Interpreted as:</span>
              {filters.map(([k, v]) => <Badge key={k} tone="blue">{k}: {String(v)}</Badge>)}
              {result.interpreted.text && <Badge>text: “{result.interpreted.text}”</Badge>}
              {!result.semantic_available && <Badge tone="amber">semantic search unavailable (document engine offline) — keyword results only</Badge>}
            </div>
            <Card title={`Invoices (${result.invoices.length})`}>
              {!result.invoices.length ? <Empty>No invoices found.</Empty> : (
                <table className="table">
                  <thead><tr><th>Invoice</th><th>Supplier</th><th>Customer</th><th>Date</th><th className="text-right">Total</th><th>Status</th><th>Source</th><th>Match</th></tr></thead>
                  <tbody>
                    {result.invoices.map((r) => (
                      <tr key={r.invoice_id}>
                        <td><Link className="font-medium text-brand-700 hover:underline" href={`/invoices/${r.invoice_id}`}>{r.invoice_number ?? "(no number)"}</Link></td>
                        <td>{r.supplier_name ?? "—"}</td>
                        <td>{r.customer_name ?? "—"}</td>
                        <td>{r.invoice_date ?? "—"}</td>
                        <td className="text-right font-mono">{money(r.total, r.currency)}</td>
                        <td><StatusBadge status={r.review_status} /></td>
                        <td className="text-xs"><Link className="text-brand-600 hover:underline" href={`/documents/${r.document_id}`}>{r.filename}</Link><div className="text-slate-400">{r.source.sheet ? `${r.source.sheet} row ${r.source.row}` : r.source.pages.length ? `p. ${r.source.pages.join(", ")}` : ""}</div></td>
                        <td><Badge>{r.match}{r.match === "semantic" ? ` ${(r.score * 100).toFixed(0)}%` : ""}</Badge></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Card>
            {result.passages.length > 0 && (
              <Card title={`Matching passages (${result.passages.length})`}>
                <ul className="space-y-3">
                  {result.passages.map((p, i) => (
                    <li key={i} className="text-sm">
                      <div className="flex items-center gap-2 text-xs">
                        <Link className="font-medium text-brand-700 hover:underline" href={`/documents/${p.document_id}`}>{p.filename}</Link>
                        <span className="text-slate-400">{p.sheet_name ? `sheet ${p.sheet_name}` : `page ${p.page_number}`}</span>
                        <Badge>{p.match}</Badge>
                      </div>
                      {/* ts_headline output only contains <b> tags around matched terms; render as text with markers instead of HTML */}
                      <p className="mt-1 text-slate-600">{p.snippet.replace(/<\/?b>/g, "")}</p>
                    </li>
                  ))}
                </ul>
              </Card>
            )}
          </>
        )}
      </div>
    </>
  );
}
