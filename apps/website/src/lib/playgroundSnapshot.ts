export interface PreludeDemo {
  readonly title: string;
  readonly prelude: string;
  readonly source: string;
}

export interface SandboxSnapshot {
  readonly version: 2;
  readonly title: string;
  readonly template: string;
  readonly files: Readonly<Record<string, string>>;
  readonly overrides: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export type StoredSnapshot = (PreludeDemo & { readonly version: 1 }) | SandboxSnapshot;

export const MAX_SNAPSHOT_BYTES = 128 * 1024;
export const snapshotIdPattern = /^[a-f0-9]{32}$/;

const TEMPLATE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeRelativePath(path: string): boolean {
  if (!path || path.length > 256 || path.startsWith("/") || path.includes("\\") || path.includes("\0")) return false;
  if (FORBIDDEN_KEYS.has(path)) return false;
  const parts = path.split("/");
  return parts.every(part => part.length > 0 && part !== "." && part !== ".." && !FORBIDDEN_KEYS.has(part));
}

export function snapshotByteLength(snapshot: unknown): number {
  return new TextEncoder().encode(JSON.stringify(snapshot)).byteLength;
}

export function readSnapshot(value: unknown): PreludeDemo | null {
  if (!isPlainRecord(value)) return null;
  if (
    value.version !== 1 ||
    typeof value.title !== "string" ||
    !value.title.trim() ||
    value.title.length > 160 ||
    typeof value.prelude !== "string" ||
    typeof value.source !== "string"
  ) {
    return null;
  }
  return { title: value.title, prelude: value.prelude, source: value.source };
}

export function readSandboxSnapshot(value: unknown): SandboxSnapshot | null {
  if (!isPlainRecord(value)) return null;
  if (
    value.version !== 2 ||
    typeof value.title !== "string" ||
    !value.title.trim() ||
    value.title.length > 160 ||
    typeof value.template !== "string" ||
    !TEMPLATE_ID.test(value.template) ||
    !isPlainRecord(value.files) ||
    !isPlainRecord(value.overrides)
  ) {
    return null;
  }

  const fileEntries = Object.entries(value.files);
  if (fileEntries.length === 0) return null;
  const files: Record<string, string> = {};
  for (const [path, source] of fileEntries) {
    if (!isSafeRelativePath(path) || typeof source !== "string") return null;
    files[path] = source;
  }

  const overrides: Record<string, Record<string, string>> = {};
  for (const [pkgName, pkgFiles] of Object.entries(value.overrides)) {
    if (!PACKAGE_NAME.test(pkgName) || FORBIDDEN_KEYS.has(pkgName) || !isPlainRecord(pkgFiles)) return null;
    const normalizedFiles: Record<string, string> = {};
    for (const [relPath, source] of Object.entries(pkgFiles)) {
      if (!isSafeRelativePath(relPath) || typeof source !== "string") return null;
      normalizedFiles[relPath] = source;
    }
    overrides[pkgName] = normalizedFiles;
  }

  const snapshot: SandboxSnapshot = {
    version: 2,
    title: value.title,
    template: value.template,
    files,
    overrides,
  };
  if (snapshotByteLength(snapshot) > MAX_SNAPSHOT_BYTES) return null;
  return snapshot;
}

export function readAnySnapshot(value: unknown): StoredSnapshot | null {
  const v1 = readSnapshot(value);
  if (v1) {
    const stored: StoredSnapshot = { version: 1, ...v1 };
    return snapshotByteLength(stored) <= MAX_SNAPSHOT_BYTES ? stored : null;
  }
  return readSandboxSnapshot(value);
}
