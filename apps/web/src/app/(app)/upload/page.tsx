"use client";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Card, PageHeader, ProgressBar, StatusBadge } from "@/components/ui";
import { api } from "@/lib/api";
import { bytes, pct } from "@/lib/format";

const ACCEPT = [".pdf", ".jpg", ".jpeg", ".png", ".tif", ".tiff", ".xlsx", ".xls", ".csv"];
const MAX_MB = 100;

interface Item {
  key: string;
  file: File;
  uploadProgress: number;
  state: "ready" | "uploading" | "uploaded" | "rejected" | "error";
  message?: string;
  documentId?: string;
  status?: { status: string; progress_percent: number; current_stage: string | null; error_message: string | null; pages_failed: number };
}

function uploadOne(file: File, idempotencyKey: string, onProgress: (p: number) => void): Promise<{ status: number; body: { results?: { status: string; document_id?: string; error?: string; warning?: string }[]; error?: { message: string } } }> {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    form.append("files", file);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/documents/upload");
    xhr.setRequestHeader("Idempotency-Key", idempotencyKey);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress((e.loaded / e.total) * 100);
    xhr.onload = () => {
      try {
        resolve({ status: xhr.status, body: JSON.parse(xhr.responseText) });
      } catch {
        reject(new Error(`Upload failed (${xhr.status})`));
      }
    };
    xhr.onerror = () => reject(new Error("Network error during upload"));
    xhr.send(form);
  });
}

export default function UploadPage() {
  const [items, setItems] = useState<Item[]>([]);
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const update = (key: string, patch: Partial<Item>) => setItems((prev) => prev.map((i) => (i.key === key ? { ...i, ...patch } : i)));

  function addFiles(list: FileList | null) {
    if (!list) return;
    const next: Item[] = Array.from(list).map((file) => {
      const ext = file.name.toLowerCase().match(/\.[a-z0-9]+$/)?.[0] ?? "";
      const key = `${file.name}-${file.size}-${file.lastModified}-${crypto.randomUUID()}`;
      if (!ACCEPT.includes(ext)) return { key, file, uploadProgress: 0, state: "rejected", message: `Unsupported type ${ext || "(none)"}` };
      if (file.size > MAX_MB * 1024 * 1024) return { key, file, uploadProgress: 0, state: "rejected", message: `Larger than ${MAX_MB} MB` };
      if (file.size === 0) return { key, file, uploadProgress: 0, state: "rejected", message: "Empty file" };
      return { key, file, uploadProgress: 0, state: "ready" };
    });
    setItems((prev) => [...prev, ...next]);
  }

  async function uploadAll() {
    const ready = items.filter((i) => i.state === "ready" || i.state === "error");
    // Bounded client concurrency: 3 parallel uploads.
    const queue = [...ready];
    await Promise.all(Array.from({ length: 3 }, async () => {
      for (let item = queue.shift(); item; item = queue.shift()) {
        const it = item;
        update(it.key, { state: "uploading", message: undefined });
        try {
          const { status, body } = await uploadOne(it.file, it.key, (p) => update(it.key, { uploadProgress: p }));
          const r = body.results?.[0];
          if (r && (r.status === "accepted" || r.status === "duplicate")) update(it.key, { state: "uploaded", uploadProgress: 100, documentId: r.document_id, message: r.warning ?? (r.status === "duplicate" ? "Already uploaded" : undefined) });
          else update(it.key, { state: status === 429 ? "error" : "rejected", message: r?.error ?? body.error?.message ?? `HTTP ${status}` });
        } catch (e) {
          update(it.key, { state: "error", message: (e as Error).message });
        }
      }
    }));
  }

  // Poll processing status for uploaded documents that are still running.
  useEffect(() => {
    const t = setInterval(async () => {
      const active = items.filter((i) => i.documentId && (!i.status || ["uploaded", "queued", "processing"].includes(i.status.status)));
      for (const it of active) {
        try {
          const s = await api<Item["status"]>(`/api/documents/${it.documentId}/status`);
          update(it.key, { status: s });
        } catch { /* keep polling */ }
      }
    }, 2000);
    return () => clearInterval(t);
  }, [items]);

  return (
    <>
      <PageHeader title="Upload center" description="PDF (digital or scanned), JPG, PNG, TIFF, XLSX, XLS and CSV. Up to 100 MB per file." />
      <div className="space-y-6">
        <div
          onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => { e.preventDefault(); setDragging(false); addFiles(e.dataTransfer.files); }}
          onClick={() => inputRef.current?.click()}
          className={`cursor-pointer rounded-lg border-2 border-dashed p-10 text-center transition ${dragging ? "border-brand-500 bg-brand-50" : "border-slate-300 bg-white hover:border-brand-500"}`}
        >
          <p className="text-base font-medium text-slate-700">Drag and drop files here, or click to browse</p>
          <p className="mt-1 text-sm text-slate-500">{ACCEPT.join(" ")}</p>
          <p className="mt-3 text-xs text-amber-700">Use synthetic or anonymized documents only (Gemini free tier).</p>
          <input ref={inputRef} type="file" multiple accept={ACCEPT.join(",")} className="hidden" onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }} />
        </div>
        <Card
          title={`Files (${items.length})`}
          actions={<div className="flex gap-2"><button className="btn-secondary" onClick={() => setItems([])}>Clear</button><button className="btn-primary" disabled={!items.some((i) => i.state === "ready" || i.state === "error")} onClick={uploadAll}>Upload</button></div>}
        >
          {items.length === 0 ? <p className="text-sm text-slate-500">No files selected.</p> : (
            <table className="table">
              <thead><tr><th>File</th><th>Size</th><th className="w-48">Upload</th><th className="w-56">Processing</th><th>Notes</th></tr></thead>
              <tbody>
                {items.map((i) => (
                  <tr key={i.key}>
                    <td className="font-medium">{i.documentId ? <Link className="text-brand-700 hover:underline" href={`/documents/${i.documentId}`}>{i.file.name}</Link> : i.file.name}</td>
                    <td className="text-slate-500">{bytes(i.file.size)}</td>
                    <td>{i.state === "rejected" ? <StatusBadge status="rejected" /> : <ProgressBar value={i.uploadProgress} tone={i.state === "error" ? "red" : "brand"} />}</td>
                    <td>
                      {i.status ? (
                        <div className="space-y-1">
                          <div className="flex items-center gap-2"><StatusBadge status={i.status.status} /><span className="text-xs text-slate-500">{i.status.current_stage?.replace(/_/g, " ").toLowerCase()}</span></div>
                          <ProgressBar value={pct(i.status.progress_percent)} tone={i.status.status === "failed" ? "red" : i.status.status === "rate_limited" ? "amber" : "brand"} />
                        </div>
                      ) : i.state === "uploaded" ? <span className="text-xs text-slate-500">queued…</span> : null}
                    </td>
                    <td className="text-xs text-slate-600">{i.status?.error_message ?? i.message}{i.status?.pages_failed ? ` · ${i.status.pages_failed} page(s) failed` : ""}</td>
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
