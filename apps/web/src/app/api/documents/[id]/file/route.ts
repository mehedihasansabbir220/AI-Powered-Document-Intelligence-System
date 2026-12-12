import fs from "node:fs";
import { Readable } from "node:stream";
import { audit } from "@/server/audit";
import { route, uuidParam } from "@/server/http";
import { getAccessibleDocument } from "@/server/repos/documents";
import { resolveStoragePath } from "@/server/storage";

export const runtime = "nodejs";

/** Streams the original file to authorized users only. Files are never served from /public. */
export const GET = route<{ id: string }>({}, async (req, { user, params }) => {
  const doc = await getAccessibleDocument(user, uuidParam(params.id));
  const path = resolveStoragePath(doc.storage_key);
  const stat = await fs.promises.stat(path);
  await audit({ documentId: doc.id, actorId: user.id, eventType: "document.viewed", message: "Original file accessed" });
  const download = req.nextUrl.searchParams.get("download") === "1";
  const inline = !download && ["pdf", "image"].includes(doc.file_kind) && doc.mime_type !== "image/tiff";
  return new Response(Readable.toWeb(fs.createReadStream(path)) as ReadableStream, {
    headers: {
      "content-type": doc.mime_type,
      "content-length": String(stat.size),
      "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(doc.original_filename)}`,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'",
    },
  });
});
