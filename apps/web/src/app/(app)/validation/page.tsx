"use client";
import Link from "next/link";
import { useState } from "react";
import { Card, Empty, ErrorNote, Loading, PageHeader, Pagination, StatusBadge } from "@/components/ui";
import { useApi } from "@/lib/api";
import { dateTime } from "@/lib/format";

interface Row { id: string; invoice_id: string; document_id: string; rule_code: string; severity: string; field: string | null; message: string; expected_value: string | null; actual_value: string | null; is_resolved: boolean; invoice_number: string | null; supplier_name: string | null; original_filename: string; created_at: string }
interface Resp { data: Row[]; by_rule: { rule_code: string; severity: string; count: number }[]; pagination: { total: number; total_pages: number } }

export default function ValidationPage() {
  const [page, setPage] = useState(1);
  const [severity, setSeverity] = useState("");
  const [rule, setRule] = useState("");
  const [resolved, setResolved] = useState("false");
  const qs = new URLSearchParams({ page: String(page), ...(severity && { severity }), ...(rule && { rule_code: rule }), ...(resolved && { resolved }) });
  const { data, error, loading } = useApi<Resp>(`/api/validation-errors?${qs}`);
  return (
    <>
      <PageHeader title="Validation errors" description="Deterministic financial checks (Decimal arithmetic) and duplicate detection." />
      <div className="grid gap-6 lg:grid-cols-4">
        <Card title="Open by rule" className="lg:col-span-1">
          {!data?.by_rule.length ? <p className="text-sm text-slate-500">No open issues.</p> : (
            <ul className="space-y-1 text-sm">
              {data.by_rule.map((r) => (
                <li key={r.rule_code + r.severity}>
                  <button className={`flex w-full justify-between rounded px-2 py-1 hover:bg-slate-50 ${rule === r.rule_code ? "bg-brand-50" : ""}`} onClick={() => { setRule(rule === r.rule_code ? "" : r.rule_code); setPage(1); }}>
                    <span className="font-mono text-xs">{r.rule_code}</span><span className={r.severity === "error" ? "text-red-600" : "text-amber-600"}>{r.count}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card className="lg:col-span-3">
          <div className="mb-4 flex flex-wrap gap-2">
            <select className="input max-w-[10rem]" value={severity} onChange={(e) => { setSeverity(e.target.value); setPage(1); }}>
              <option value="">All severities</option><option value="error">Errors</option><option value="warning">Warnings</option><option value="info">Info</option>
            </select>
            <select className="input max-w-[10rem]" value={resolved} onChange={(e) => { setResolved(e.target.value); setPage(1); }}>
              <option value="false">Open</option><option value="true">Resolved</option><option value="">All</option>
            </select>
          </div>
          <ErrorNote error={error} />
          {loading && !data ? <Loading /> : !data?.data.length ? <Empty>No validation issues match.</Empty> : (
            <>
              <div className="overflow-x-auto">
                <table className="table">
                  <thead><tr><th>Severity</th><th>Rule</th><th>Invoice</th><th>Message</th><th>Expected / actual</th><th>Detected</th></tr></thead>
                  <tbody>
                    {data.data.map((r) => (
                      <tr key={r.id}>
                        <td><StatusBadge status={r.severity} /></td>
                        <td className="font-mono text-xs">{r.rule_code}</td>
                        <td><Link className="text-brand-700 hover:underline" href={`/invoices/${r.invoice_id}`}>{r.invoice_number ?? "(no number)"}</Link><div className="text-xs text-slate-400">{r.supplier_name ?? "—"} · {r.original_filename}</div></td>
                        <td>{r.message}</td>
                        <td className="font-mono text-xs">{r.expected_value ?? "—"} / {r.actual_value ?? "—"}</td>
                        <td className="text-xs text-slate-500">{dateTime(r.created_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Pagination page={page} totalPages={data.pagination.total_pages} onPage={setPage} />
            </>
          )}
        </Card>
      </div>
    </>
  );
}
