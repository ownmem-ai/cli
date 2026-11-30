/** Copied from ownmem-app/lib/vfs.ts (types, constants and path rules; the in-memory MemoryFS class is not needed). */
/**
 * In-memory virtual file system for the decrypted vault: a folder tree under /memories.
 * Directories are implicit (derived from file paths). Deletions leave tombstones so that
 * per-file "newer wins" merges across devices can propagate deletes.
 */

export const ROOT = "/memories";
/** Authoritative merged layer (changes only via Distill or explicit user edits). */
export const SHARED_ROOT = "/memories/shared";
/** Per-device areas: the assistant on a device writes only to its own folder. */
export const DEVICES_ROOT = "/memories/devices";
export const RESIDENT_PATH = "/memories/shared/resident.md";
const TEXT_EXT = /\.(md|markdown|txt|json|csv|yaml|yml|org)$/i;
export const MAX_FILE_BYTES = 512 * 1024;
/** Chat transcripts live beside memories in the same encrypted vault, but outside /memories. */
export const CHATS_ROOT = "/chats";
export const MAX_CHAT_BYTES = 4 * 1024 * 1024;
/** Only /memories/** is visible to memory_* tools and the search index. */
export const isMemoryPath = (p: string) => p.startsWith(ROOT + "/");

export type FileEntry = { content: string; mtime: number };
export type Tombstone = { deleted: true; mtime: number };
export type Snapshot = { files: Record<string, FileEntry>; tombstones: Record<string, number> };

export class PathError extends Error {}

/** Normalize and validate a model- or user-supplied path. Returns an absolute /memories path. */
export function normalizePath(input: unknown): string {
  if (typeof input !== "string" || !input.trim()) throw new PathError("Path must be a non-empty string such as /memories/profile.md.");
  let p = input.trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "");
  if (p === "memories" || p.startsWith("memories/")) p = "/" + p;
  if (!p.startsWith("/")) p = `${ROOT}/${p}`;
  const parts: string[] = [];
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") throw new PathError(`Path "${input}" contains "..". Use an absolute path under ${ROOT}/.`);
    if (/[\u0000-\u001f]/.test(seg)) throw new PathError(`Path "${input}" contains control characters.`);
    parts.push(seg);
  }
  const out = "/" + parts.join("/");
  if (out !== ROOT && !out.startsWith(ROOT + "/")) throw new PathError(`Path "${input}" is outside ${ROOT}. All memory paths must start with ${ROOT}/.`);
  return out;
}

export function assertFilePath(p: string): void {
  if (p === ROOT) throw new PathError(`${ROOT} is the root directory, not a file. Use a path like ${ROOT}/notes.md.`);
  const name = p.split("/").pop()!;
  if (!TEXT_EXT.test(name)) throw new PathError(`"${p}" must be a text file ending in .md (or .txt/.json/.csv/.yaml).`);
}

export const DEFAULT_RESIDENT = `# Resident memory

Short, always-loaded facts about me (keep under ~30 lines).
The assistant reads this at the start of every conversation; everything else is searched on demand.

- Name:
- Language:
- Preferences:
`;
