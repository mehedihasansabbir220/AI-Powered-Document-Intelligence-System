import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { uploadRoot } from "./env";

export const ALLOWED_EXTENSIONS = new Set([".pdf", ".jpg", ".jpeg", ".png", ".tif", ".tiff", ".xlsx", ".xls", ".csv"]);

/** Strip directories, control chars and unsafe characters; keep a readable display name. */
export function sanitizeFilename(name: string): string {
  const base = path.basename(name.replace(/\\/g, "/"));
  const cleaned = base
    .normalize("NFKC")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[^\p{L}\p{N}._ ()-]/gu, "_")
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 200);
  return cleaned || "document";
}

/** Storage keys are server-generated (UUID-based); user input never becomes part of a path. */
export function newStorageKey(ext: string): string {
  const now = new Date();
  const dir = `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  return `${dir}/${crypto.randomUUID()}${ext.toLowerCase()}`;
}

export function resolveStoragePath(storageKey: string): string {
  const root = path.resolve(uploadRoot());
  const full = path.resolve(root, storageKey);
  if (!full.startsWith(root + path.sep)) throw new Error("storage key escapes upload root");
  return full;
}

export async function saveFile(storageKey: string, data: Buffer): Promise<string> {
  const full = resolveStoragePath(storageKey);
  await fs.promises.mkdir(path.dirname(full), { recursive: true, mode: 0o700 });
  await fs.promises.writeFile(full, data, { mode: 0o600, flag: "wx" });
  return full;
}

export async function deleteFile(storageKey: string): Promise<void> {
  await fs.promises.rm(resolveStoragePath(storageKey), { force: true });
}

export function sha256(data: Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}
