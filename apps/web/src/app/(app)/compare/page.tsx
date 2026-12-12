"use client";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { Badge, Card, Empty, ErrorNote, PageHeader, StatusBadge } from "@/components/ui";
import { api, useApi } from "@/lib/api";
import { dateTime } from "@/lib/format";

interface Doc { id: string; original_filename: string; file_kind: string; status: string; invoice_count: number }
interface Cmp { id: string; comparison_type: string; outcome: string; matched_pairs: number; discrepancy_count: number; requires_review: boolean; triggered_by: string; created_at: string; left_filename: string; right_filename: string }

function CompareInner() {
  const router = useRouter();
  const sp = useSearchParams();
  const [left, setLeft] = useState(sp.get("left") ?? "");
  const [right, setRight] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<Error | null>(null);
  const docs = useApi<{ data: Doc[] }>("/api/documents?page_size=100");
  const history = useApi<{ data: Cmp[] }>("/api/verification/comparisons");
  const ready = (docs.data?.data ?? []).filter((d) => ["completed", "needs_review"].includes(d.status));

  async function run() {
    setBusy(true);
    setErr(null);
    try {
      const res = await api<{ comparison: { id: string } }>("/api/verification/compare", { method: "POST", body: JSON.stringify({ left_document_id: left, right_document_id: right }) });
      router.push(`/compare/${res.comparison.id}`);
    } catch (e) {
      setErr(e as Error);
      setBusy(false);
    }
  }
  const option = (d: Doc) => <option key={d.id} value={d.id}>{d.original_filename} ({d.file_kind}, {d.invoice_count} inv.)</option>;
  return (
    <>
      <PageHeader title="Cross-document verification" description="PDF vs PDF and PDF vs Excel/CSV. Records are matched on normalized invoice numbers; similar text alone never counts as a match." />
      <div className="space-y-6">
        <Card title="New comparison">
          <div className="grid gap-3 md:grid-cols-[1fr_1fr_auto] md:items-end">
            <label className="text-sm"><span className="mb-1 block text-slate-600">Document A</span>
              <select className="input" value={left} onChange={(e) => setLeft(e.target.value)}><option value="">Select…</option>{ready.map(option)}</select>
            </label>
            <label className="text-sm"><span className="mb-1 block text-slate-600">Document B (PDF or spreadsheet)</span>
              <select className="input" value={right} onChange={(e) => setRight(e.target.value)}><option value="">Select…</option>{ready.filter((d) => d.id !== left).map(option)}</select>
            </label>
            <button className="btn-primary" disabled={!left || !right || busy} onClick={run}>{busy ? "Comparing…" : "Compare"}</button>
          </div>
          <div className="mt-3"><ErrorNote error={err} /></div>
        </Card>
        <Card title="Comparison history">
          {!history.data?.data.length ? <Empty>No comparisons yet.</Empty> : (
            <table className="table">
              <thead><tr><th>Documents</th><th>Type</th><th>Outcome</th><th>Matched</th><th>Discrepancies</th><th>Trigger</th><th>When</th></tr></thead>
              <tbody>
                {history.data.data.map((c) => (
                  <tr key={c.id}>
                    <td><Link className="text-brand-700 hover:underline" href={`/compare/${c.id}`}>{c.left_filename} ↔ {c.right_filename}</Link></td>
                    <td><Badge>{c.comparison_type.replace("_", " vs ")}</Badge></td>
                    <td><StatusBadge status={c.outcome} />{c.requires_review && <span className="ml-1 text-xs text-amber-700">review</span>}</td>
                    <td>{c.matched_pairs}</td>
                    <td className={c.discrepancy_count ? "font-medium text-red-600" : ""}>{c.discrepancy_count}</td>
                    <td className="text-xs">{c.triggered_by}</td>
                    <td className="text-xs text-slate-500">{dateTime(c.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      </div>
    </>
  );
}

export default function ComparePage() {
  return <Suspense><CompareInner /></Suspense>;
}
