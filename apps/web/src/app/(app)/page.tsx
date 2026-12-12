"use client";
import Link from "next/link";
import { Card, Empty, ErrorNote, Loading, PageHeader, ProgressBar, Stat, StatusBadge } from "@/components/ui";
import { useApi } from "@/lib/api";
import { dateTime, money, pct } from "@/lib/format";

interface Dashboard {
  total_documents: number; processed: number; pending: number; failed: number; documents_needing_review: number; rate_limited: number;
  total_pages: number; total_invoices: number; invoices_needing_review: number;
  totals_by_currency: { currency: string; total: string; invoices: number }[];
  recent_documents: { id: string; original_filename: string; status: string; file_kind: string; progress_percent: string; created_at: string }[];
  top_validation_errors: { rule_code: string; count: number }[];
}

export default function DashboardPage() {
  const { data, error, loading } = useApi<Dashboard>("/api/dashboard", { pollMs: 5000 });
  if (loading && !data) return <Loading />;
  return (
    <>
      <PageHeader title="Dashboard" description="Live figures computed from processed documents." actions={<Link href="/upload" className="btn-primary">Upload documents</Link>} />
      <ErrorNote error={error} />
      {data && (
        <div className="space-y-6">
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-6">
            <Stat label="Total documents" value={data.total_documents} hint={`${data.total_pages} pages`} />
            <Stat label="Processed" value={data.processed} tone="green" />
            <Stat label="Pending" value={data.pending} />
            <Stat label="Failed" value={data.failed} tone={data.failed ? "red" : undefined} />
            <Stat label="Invoices needing review" value={data.invoices_needing_review} hint={`of ${data.total_invoices} invoices`} tone={data.invoices_needing_review ? "amber" : undefined} />
            <Stat
              label="Extracted invoice value"
              value={data.totals_by_currency.length ? money(data.totals_by_currency[0].total, data.totals_by_currency[0].currency) : "—"}
              hint={data.totals_by_currency.length > 1 ? `+ ${data.totals_by_currency.length - 1} other currenc${data.totals_by_currency.length > 2 ? "ies" : "y"}` : "excludes duplicates & rejected"}
            />
          </div>
          {data.rate_limited > 0 && (
            <div className="rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
              {data.rate_limited} document(s) paused because the Gemini free-tier quota was exhausted. Progress is saved; reprocess them after the quota resets.
            </div>
          )}
          <div className="grid gap-6 lg:grid-cols-3">
            <Card title="Recent documents" className="lg:col-span-2">
              {data.recent_documents.length === 0 ? (
                <Empty>No documents yet. <Link className="text-brand-600 underline" href="/upload">Upload</Link> synthetic invoices to get started.</Empty>
              ) : (
                <table className="table">
                  <thead><tr><th>File</th><th>Status</th><th className="w-40">Progress</th><th>Uploaded</th></tr></thead>
                  <tbody>
                    {data.recent_documents.map((d) => (
                      <tr key={d.id}>
                        <td><Link className="font-medium text-brand-700 hover:underline" href={`/documents/${d.id}`}>{d.original_filename}</Link><div className="text-xs text-slate-400">{d.file_kind}</div></td>
                        <td><StatusBadge status={d.status} /></td>
                        <td><ProgressBar value={pct(d.progress_percent)} tone={d.status === "failed" ? "red" : "brand"} /></td>
                        <td className="text-slate-500">{dateTime(d.created_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Card>
            <div className="space-y-6">
              <Card title="Invoice value by currency">
                {data.totals_by_currency.length === 0 ? <p className="text-sm text-slate-500">No extracted invoices yet.</p> : (
                  <ul className="space-y-2 text-sm">
                    {data.totals_by_currency.map((t) => (
                      <li key={t.currency} className="flex justify-between"><span className="text-slate-500">{t.currency} · {t.invoices} inv.</span><span className="font-medium">{money(t.total)}</span></li>
                    ))}
                  </ul>
                )}
              </Card>
              <Card title="Top open validation errors" actions={<Link href="/validation" className="text-xs text-brand-600">View all</Link>}>
                {data.top_validation_errors.length === 0 ? <p className="text-sm text-slate-500">No open errors.</p> : (
                  <ul className="space-y-2 text-sm">
                    {data.top_validation_errors.map((e) => (
                      <li key={e.rule_code} className="flex justify-between"><span className="font-mono text-xs">{e.rule_code}</span><span className="font-medium text-red-600">{e.count}</span></li>
                    ))}
                  </ul>
                )}
              </Card>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
