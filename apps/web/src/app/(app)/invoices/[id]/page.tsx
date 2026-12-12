"use client";
import Link from "next/link";
import { use, useEffect, useState } from "react";
import { DocumentPreview } from "@/components/DocumentPreview";
import { Badge, Card, ErrorNote, Loading, PageHeader, StatusBadge } from "@/components/ui";
import { api, ApiError, useApi } from "@/lib/api";
import { dateTime, money } from "@/lib/format";

type Val = string | null;
interface LineItem { description: Val; quantity: Val; unit_price: Val; amount: Val; source_page: number | null }
interface Invoice {
  id: string; document_id: string; original_filename: string; file_kind: string; mime_type: string; source_kind: string; source_pages: number[]; source_sheet: Val; source_row: number | null;
  invoice_number: Val; invoice_date: Val; supplier_name: Val; customer_name: Val; subtotal: Val; tax: Val; discount: Val; shipping: Val; other_charges: Val; total: Val; currency: Val;
  field_confidence: Record<string, number>; field_evidence: Record<string, { page?: number | null; text?: string | null; sheet?: string; cell?: string; raw?: unknown }>;
  missing_fields: string[]; uncertain_fields: string[]; conflicts: { field: string; values: string[]; note: string | null }[];
  review_status: string; duplicate_of_invoice_id: Val; extraction_model: Val; updated_at: string;
  line_items: LineItem[];
  validation_errors: { id: string; rule_code: string; severity: string; field: Val; message: string; expected_value: Val; actual_value: Val; is_resolved: boolean }[];
  corrections: { field: string; old_value: Val; new_value: Val; reason: Val; created_at: string; corrected_by: string }[];
}

const FIELDS: { key: keyof Invoice; label: string; type?: "date" | "money" }[] = [
  { key: "invoice_number", label: "Invoice number" },
  { key: "invoice_date", label: "Invoice date", type: "date" },
  { key: "supplier_name", label: "Supplier" },
  { key: "customer_name", label: "Customer" },
  { key: "currency", label: "Currency" },
  { key: "subtotal", label: "Subtotal", type: "money" },
  { key: "tax", label: "Tax", type: "money" },
  { key: "discount", label: "Discount", type: "money" },
  { key: "shipping", label: "Shipping", type: "money" },
  { key: "other_charges", label: "Other charges", type: "money" },
  { key: "total", label: "Total", type: "money" },
];

const toInput = (v: Val, money?: boolean) => (v === null ? "" : money ? String(Number(v)) : v);

export default function InvoiceReviewPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { data, error, loading, setData } = useApi<{ invoice: Invoice }>(`/api/invoices/${id}`);
  const [form, setForm] = useState<Record<string, string>>({});
  const [items, setItems] = useState<LineItem[]>([]);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<Error | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const inv = data?.invoice;

  useEffect(() => {
    if (!inv) return;
    setForm(Object.fromEntries(FIELDS.map((f) => [f.key, toInput(inv[f.key] as Val, f.type === "money")])));
    setItems(inv.line_items.map((li) => ({ ...li, quantity: li.quantity === null ? null : String(Number(li.quantity)), unit_price: li.unit_price === null ? null : String(Number(li.unit_price)), amount: li.amount === null ? null : String(Number(li.amount)) })));
  }, [inv]);

  async function save(review_status?: "approved" | "rejected" | "needs_review") {
    if (!inv) return;
    setSaving(true);
    setSaveError(null);
    setNotice(null);
    try {
      const body: Record<string, unknown> = { expected_updated_at: inv.updated_at };
      for (const f of FIELDS) {
        const v = form[f.key as string]?.trim() ?? "";
        body[f.key as string] = v === "" ? null : f.key === "currency" ? v.toUpperCase() : v;
      }
      body.line_items = items.map((li) => ({ description: li.description || null, quantity: li.quantity || null, unit_price: li.unit_price || null, amount: li.amount || null, source_page: li.source_page }));
      if (review_status) body.review_status = review_status;
      if (reason.trim()) body.reason = reason.trim();
      const res = await api<{ invoice: Invoice; changes: number }>(`/api/invoices/${id}`, { method: "PATCH", body: JSON.stringify(body) });
      setData({ invoice: res.invoice });
      setReason("");
      setNotice(res.changes ? `Saved ${res.changes} correction(s); validation re-run.` : review_status ? `Marked as ${review_status.replace("_", " ")}.` : "No changes.");
    } catch (e) {
      setSaveError(e as Error);
      // A 422 means the corrections WERE saved (only approval was refused): load the new version,
      // otherwise the next save would be rejected as a conflict. The reason text is kept.
      if (e instanceof ApiError && e.status === 422 && e.code === "unresolved_errors") await reloadInvoice();
    } finally {
      setSaving(false);
    }
  }

  async function reloadInvoice() {
    try {
      setData(await api<{ invoice: Invoice }>(`/api/invoices/${id}`));
    } catch (e) {
      setSaveError(e as Error);
    }
  }

  async function resolve(errorId: string) {
    const why = window.prompt("Reason for resolving this validation error (required):");
    if (!why || why.trim().length < 3) return;
    try {
      await api(`/api/validation-errors/${errorId}/resolve`, { method: "POST", body: JSON.stringify({ reason: why.trim() }) });
      const fresh = await api<{ invoice: Invoice }>(`/api/invoices/${id}`);
      setData(fresh);
    } catch (e) {
      setSaveError(e as Error);
    }
  }

  if (loading && !inv) return <Loading />;
  if (error) return <ErrorNote error={error} />;
  if (!inv) return null;
  const firstPage = inv.source_pages[0];
  const open = inv.validation_errors.filter((e) => !e.is_resolved);
  const confidenceBadge = (key: string) => {
    const c = inv.field_confidence[key];
    if (c === undefined) return null;
    return <Badge tone={c >= 0.9 ? "green" : c >= 0.7 ? "amber" : "red"}>{Math.round(c * 100)}%</Badge>;
  };
  const evidenceFor = (key: string) => {
    const ev = inv.field_evidence[key];
    if (!ev) return null;
    if (ev.cell) return `${ev.sheet}!${ev.cell}: ${String(ev.raw)}`;
    return `${ev.page ? `p.${ev.page}: ` : ""}“${ev.text ?? ""}”`;
  };

  return (
    <>
      <PageHeader
        title={`Invoice ${inv.invoice_number ?? "(no number)"}`}
        description={`From ${inv.original_filename}${inv.source_sheet ? ` · ${inv.source_sheet} row ${inv.source_row}` : firstPage ? ` · page(s) ${inv.source_pages.join(", ")}` : ""}${inv.extraction_model ? ` · ${inv.extraction_model}` : ""}`}
        actions={<><StatusBadge status={inv.review_status} /><Link className="btn-secondary" href={`/documents/${inv.document_id}`}>Document</Link></>}
      />
      <div className="grid gap-6 xl:grid-cols-2">
        <div className="space-y-6">
          {inv.duplicate_of_invoice_id && (
            <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
              Exact duplicate of <Link className="underline" href={`/invoices/${inv.duplicate_of_invoice_id}`}>another invoice</Link>.
            </div>
          )}
          <Card title="Extracted fields" actions={<span className="text-xs text-slate-400">confidence · source evidence</span>}>
            <div className="space-y-3">
              {FIELDS.map((f) => {
                const key = f.key as string;
                const missing = inv.missing_fields.includes(key);
                const uncertain = inv.uncertain_fields.includes(key);
                return (
                  <div key={key} className="grid grid-cols-1 gap-1 sm:grid-cols-[9rem_1fr] sm:items-start">
                    <label className="pt-1.5 text-sm text-slate-600">{f.label}</label>
                    <div>
                      <div className="flex items-center gap-2">
                        <input
                          className={`input ${uncertain ? "border-amber-400" : ""}`}
                          type={f.type === "date" ? "date" : "text"}
                          inputMode={f.type === "money" ? "decimal" : undefined}
                          value={form[key] ?? ""}
                          onChange={(e) => setForm({ ...form, [key]: e.target.value })}
                          placeholder={missing ? "not found in document" : ""}
                        />
                        {confidenceBadge(key)}
                        {uncertain && <Badge tone="amber">uncertain</Badge>}
                      </div>
                      {evidenceFor(key) && <p className="mt-0.5 truncate text-xs text-slate-400" title={evidenceFor(key) ?? ""}>{evidenceFor(key)}</p>}
                    </div>
                  </div>
                );
              })}
            </div>
            {inv.conflicts.length > 0 && (
              <div className="mt-4 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
                <p className="font-medium">Conflicting values in the document</p>
                <ul className="mt-1 list-disc pl-5">{inv.conflicts.map((c, i) => <li key={i}>{c.field}: {c.values.join(" vs ")}{c.note ? ` (${c.note})` : ""}</li>)}</ul>
              </div>
            )}
          </Card>

          <Card title="Line items" actions={<button className="btn-secondary" onClick={() => setItems([...items, { description: "", quantity: null, unit_price: null, amount: null, source_page: null }])}>Add line</button>}>
            {items.length === 0 ? <p className="text-sm text-slate-500">No line items.</p> : (
              <div className="overflow-x-auto">
                <table className="table">
                  <thead><tr><th>Description</th><th className="w-20">Qty</th><th className="w-28">Unit price</th><th className="w-28">Amount</th><th className="w-12">Page</th><th /></tr></thead>
                  <tbody>
                    {items.map((li, i) => {
                      const set = (patch: Partial<LineItem>) => setItems(items.map((x, j) => (j === i ? { ...x, ...patch } : x)));
                      const expected = li.quantity && li.unit_price ? Number(li.quantity) * Number(li.unit_price) : null;
                      const off = expected !== null && li.amount !== null && li.amount !== "" && Math.abs(expected - Number(li.amount)) > 0.02;
                      return (
                        <tr key={i}>
                          <td><input className="input" value={li.description ?? ""} onChange={(e) => set({ description: e.target.value })} /></td>
                          <td><input className="input" inputMode="decimal" value={li.quantity ?? ""} onChange={(e) => set({ quantity: e.target.value })} /></td>
                          <td><input className="input" inputMode="decimal" value={li.unit_price ?? ""} onChange={(e) => set({ unit_price: e.target.value })} /></td>
                          <td><input className={`input ${off ? "border-red-400" : ""}`} inputMode="decimal" value={li.amount ?? ""} onChange={(e) => set({ amount: e.target.value })} title={off ? `qty × unit price = ${expected?.toFixed(2)}` : undefined} /></td>
                          <td className="text-xs text-slate-400">{li.source_page ?? "—"}</td>
                          <td><button className="text-xs text-red-600" onClick={() => setItems(items.filter((_, j) => j !== i))}>Remove</button></td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          <Card title="Review">
            <textarea className="input mb-3" rows={2} placeholder="Reason / note (recorded in the audit trail)" value={reason} onChange={(e) => setReason(e.target.value)} />
            <ErrorNote error={saveError} />
            {saveError instanceof ApiError && saveError.status === 409 && (
              <button className="btn-secondary mb-2" onClick={async () => { await reloadInvoice(); setSaveError(null); setNotice("Reloaded the latest version. Re-apply any edits that were not saved."); }}>
                Reload latest version
              </button>
            )}
            {notice && <p className="mb-2 text-sm text-emerald-700">{notice}</p>}
            <div className="flex flex-wrap gap-2">
              <button className="btn-primary" disabled={saving} onClick={() => save()}>Save corrections</button>
              <button className="btn-secondary" disabled={saving} onClick={() => save("approved")}>Save &amp; approve</button>
              <button className="btn-danger" disabled={saving} onClick={() => save("rejected")}>Reject</button>
            </div>
          </Card>
        </div>

        <div className="space-y-6">
          <Card title={`Validation (${open.length} open)`}>
            {inv.validation_errors.length === 0 ? <p className="text-sm text-emerald-700">All deterministic checks passed.</p> : (
              <ul className="space-y-2 text-sm">
                {inv.validation_errors.map((e) => (
                  <li key={e.id} className={`rounded-md border p-2 ${e.is_resolved ? "border-slate-100 opacity-60" : "border-slate-200"}`}>
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-2"><StatusBadge status={e.severity} /><span className="font-mono text-xs">{e.rule_code}</span></span>
                      {e.is_resolved ? <Badge tone="green">resolved</Badge> : <button className="text-xs text-brand-600 hover:underline" onClick={() => resolve(e.id)}>Resolve</button>}
                    </div>
                    <p className="mt-1">{e.message}</p>
                    {(e.expected_value || e.actual_value) && <p className="mt-0.5 font-mono text-xs text-slate-500">expected {e.expected_value ?? "—"} · actual {e.actual_value ?? "—"}</p>}
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-3 text-xs text-slate-400">Totals: {money(inv.subtotal, inv.currency)} + tax {money(inv.tax)} = {money(inv.total, inv.currency)} (checked with exact decimal arithmetic)</p>
          </Card>
          <Card title="Original document">
            <DocumentPreview documentId={inv.document_id} fileKind={inv.file_kind} mimeType={inv.mime_type} page={firstPage} />
          </Card>
          {inv.corrections.length > 0 && (
            <Card title="Correction history">
              <ul className="space-y-1 text-xs">
                {inv.corrections.map((c, i) => (
                  <li key={i}><span className="text-slate-400">{dateTime(c.created_at)}</span> · <b>{c.corrected_by}</b> changed <span className="font-mono">{c.field}</span>: “{c.old_value ?? "∅"}” → “{c.new_value ?? "∅"}”{c.reason ? ` (${c.reason})` : ""}</li>
                ))}
              </ul>
            </Card>
          )}
        </div>
      </div>
    </>
  );
}
