"use client";
import Link from "next/link";
import { use } from "react";
import { Badge, Card, ErrorNote, Loading, PageHeader, StatusBadge } from "@/components/ui";
import { useApi } from "@/lib/api";

interface Disc {
  id: string; left_invoice_id: string | null; right_invoice_id: string | null; match_basis: string; field: string; status: string;
  left_value: string | null; right_value: string | null; difference: string | null;
  left_source: { pages?: number[]; sheet?: string | null; row?: number | null }; right_source: { pages?: number[]; sheet?: string | null; row?: number | null };
  left_invoice_number: string | null; right_invoice_number: string | null;
}
interface Comparison { id: string; comparison_type: string; outcome: string; matched_pairs: number; discrepancy_count: number; unmatched_left: number; unmatched_right: number; requires_review: boolean; left_document_id: string; right_document_id: string; left_filename: string; right_filename: string; discrepancies: Disc[] }

const src = (s: Disc["left_source"]) => (s.sheet ? `${s.sheet} row ${s.row}` : s.pages?.length ? `p. ${s.pages.join(", ")}` : "");
const ROW_TONE: Record<string, string> = { match: "", mismatch: "bg-red-50", missing_left: "bg-amber-50", missing_right: "bg-amber-50" };

export default function ComparisonDetail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { data, error, loading } = useApi<{ comparison: Comparison }>(`/api/verification/comparisons/${id}`);
  if (loading && !data) return <Loading />;
  if (error) return <ErrorNote error={error} />;
  const c = data!.comparison;
  const pairs = new Map<string, Disc[]>();
  for (const d of c.discrepancies.filter((x) => x.match_basis !== "unmatched")) {
    const key = `${d.left_invoice_id}|${d.right_invoice_id}`;
    pairs.set(key, [...(pairs.get(key) ?? []), d]);
  }
  const unmatched = c.discrepancies.filter((x) => x.match_basis === "unmatched");
  return (
    <>
      <PageHeader
        title="Discrepancy report"
        description={`${c.comparison_type.replace("_", " vs ")} · ${c.matched_pairs} matched pair(s) · ${c.discrepancy_count} field discrepanc${c.discrepancy_count === 1 ? "y" : "ies"} · ${c.unmatched_left + c.unmatched_right} unmatched`}
        actions={<><StatusBadge status={c.outcome} />{c.requires_review && <Badge tone="amber">requires review</Badge>}</>}
      />
      <div className="space-y-6">
        {[...pairs.entries()].map(([key, fields]) => {
          const first = fields[0];
          return (
            <Card key={key} title={`Invoice ${first.left_invoice_number ?? "?"} ↔ ${first.right_invoice_number ?? "?"}`} actions={<Badge tone={first.match_basis === "invoice_number" ? "green" : "amber"}>matched on {first.match_basis.replace(/_/g, " ")}</Badge>}>
              <div className="overflow-x-auto">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Field</th>
                      <th><Link className="normal-case text-brand-700 hover:underline" href={`/documents/${c.left_document_id}`}>{c.left_filename}</Link> <span className="normal-case font-normal">{src(first.left_source)}</span></th>
                      <th><Link className="normal-case text-brand-700 hover:underline" href={`/documents/${c.right_document_id}`}>{c.right_filename}</Link> <span className="normal-case font-normal">{src(first.right_source)}</span></th>
                      <th>Difference</th><th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {fields.map((f) => (
                      <tr key={f.id} className={ROW_TONE[f.status] ?? ""}>
                        <td className="font-medium">{f.field.replace(/_/g, " ")}</td>
                        <td className="font-mono text-xs">{f.left_value ?? <span className="text-slate-400">missing</span>}</td>
                        <td className="font-mono text-xs">{f.right_value ?? <span className="text-slate-400">missing</span>}</td>
                        <td className={`font-mono text-xs ${f.difference && Number(f.difference) !== 0 ? "text-red-600" : "text-slate-400"}`}>{f.difference ?? ""}</td>
                        <td><StatusBadge status={f.status} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="mt-2 flex gap-3 text-xs">
                {first.left_invoice_id && <Link className="text-brand-600 hover:underline" href={`/invoices/${first.left_invoice_id}`}>Review left invoice</Link>}
                {first.right_invoice_id && <Link className="text-brand-600 hover:underline" href={`/invoices/${first.right_invoice_id}`}>Review right invoice</Link>}
              </div>
            </Card>
          );
        })}
        {unmatched.length > 0 && (
          <Card title="Unmatched records">
            <ul className="space-y-1 text-sm">
              {unmatched.map((u) => (
                <li key={u.id}>
                  {u.left_invoice_id ? `${c.left_filename}: invoice ${u.left_value ?? "(no number)"} ${src(u.left_source)}` : `${c.right_filename}: invoice ${u.right_value ?? "(no number)"} ${src(u.right_source)}`} — no counterpart found
                </li>
              ))}
            </ul>
          </Card>
        )}
      </div>
    </>
  );
}
