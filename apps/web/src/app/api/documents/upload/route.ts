import { NextResponse } from "next/server";
import { audit } from "@/server/audit";
import { one } from "@/server/db";
import { env } from "@/server/env";
import { detectFileType } from "@/server/fileSignature";
import { badRequest, HttpError, route } from "@/server/http";
import { startRun } from "@/server/pipeline/runner";
import { ALLOWED_EXTENSIONS, deleteFile, newStorageKey, sanitizeFilename, saveFile, sha256 } from "@/server/storage";

export const runtime = "nodejs";
const MAX_FILES = 20;

interface UploadResult {
  filename: string;
  status: "accepted" | "duplicate" | "rejected";
  document_id?: string;
  run_id?: string;
  error?: string;
  warning?: string;
}

/**
 * Multipart upload of one or more files (field name "files").
 * Returns quickly: files are validated and stored, then processing is enqueued.
 * Header "Idempotency-Key" makes retries of the same request safe.
 */
export const POST = route({ role: "reviewer", rateLimitKey: "upload" }, async (req, { user }) => {
  const idempotencyKey = req.headers.get("idempotency-key")?.slice(0, 200) || null;
  const maxBytes = env().MAX_UPLOAD_MB * 1024 * 1024;
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > maxBytes * MAX_FILES) throw new HttpError(413, "payload_too_large", "Upload too large");

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    throw badRequest("Expected multipart/form-data with one or more 'files'");
  }
  const files = form.getAll("files").filter((f): f is File => f instanceof File);
  if (!files.length) throw badRequest("No files provided (use field name 'files')");
  if (files.length > MAX_FILES) throw badRequest(`At most ${MAX_FILES} files per request`);

  const results: UploadResult[] = [];
  for (const [index, file] of files.entries()) {
    const filename = sanitizeFilename(file.name);
    const ext = filename.toLowerCase().match(/\.[a-z0-9]+$/)?.[0] ?? "";
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      results.push({ filename, status: "rejected", error: `Unsupported file extension "${ext || "none"}"` });
      continue;
    }
    if (file.size === 0 || file.size > maxBytes) {
      results.push({ filename, status: "rejected", error: file.size === 0 ? "File is empty" : `File exceeds ${env().MAX_UPLOAD_MB} MB` });
      continue;
    }
    const perFileKey = idempotencyKey ? `${idempotencyKey}:${index}` : null;
    if (perFileKey) {
      const existing = await one<{ id: string }>("SELECT id FROM documents WHERE owner_id = $1 AND idempotency_key = $2", [user.id, perFileKey]);
      if (existing) {
        results.push({ filename, status: "duplicate", document_id: existing.id });
        continue;
      }
    }
    const buffer = Buffer.from(await file.arrayBuffer());
    const detected = detectFileType(buffer, filename);
    if (!detected) {
      results.push({ filename, status: "rejected", error: "File content does not match a supported type (signature check failed)" });
      continue;
    }
    const digest = sha256(buffer);
    const sameContent = await one<{ id: string }>("SELECT id FROM documents WHERE sha256 = $1 ORDER BY created_at LIMIT 1", [digest]);
    const storageKey = newStorageKey(detected.ext);
    await saveFile(storageKey, buffer);
    try {
      const doc = await one<{ id: string }>(
        `INSERT INTO documents (owner_id, original_filename, storage_key, mime_type, file_kind, size_bytes, sha256, idempotency_key, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'uploaded') RETURNING id`,
        [user.id, filename, storageKey, detected.mime, detected.kind, buffer.length, digest, perFileKey],
      );
      await audit({ documentId: doc!.id, actorId: user.id, eventType: "document.uploaded", stage: "DOCUMENT_UPLOAD", message: `Uploaded ${filename}`, details: { size: buffer.length, kind: detected.kind } });
      const runId = await startRun(doc!.id, "full", user.id);
      results.push({
        filename, status: "accepted", document_id: doc!.id, run_id: runId,
        warning: sameContent ? `Identical content was already uploaded as document ${sameContent.id}` : undefined,
      });
    } catch (err) {
      await deleteFile(storageKey);
      if ((err as { code?: string }).code === "23505") {
        const existing = await one<{ id: string }>("SELECT id FROM documents WHERE owner_id = $1 AND idempotency_key = $2", [user.id, perFileKey]);
        results.push({ filename, status: "duplicate", document_id: existing?.id });
        continue;
      }
      throw err;
    }
  }
  const accepted = results.filter((r) => r.status === "accepted").length;
  return NextResponse.json(
    { results },
    { status: accepted ? 202 : results.every((r) => r.status === "duplicate") ? 200 : 400 },
  );
});

