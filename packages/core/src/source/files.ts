/**
 * File assets (RFC 0035). The checker never reads files: a host-supplied
 * resolver answers each `File` hole with the file's identity and metadata,
 * which the checker treats as input, like module source.
 */
import { normalizeModuleId, relativeModuleId } from "../modules/graph.js";
import { sha256Bytes } from "./sha256.js";

/** A resolved file: its normalized id, digest, size, and media type detected from its bytes. */
export interface FileSource {
  readonly id: string;
  readonly sha256: string;
  readonly size: number;
  readonly mediaType: string;
}

/** A file the resolver found but refuses, such as a path outside the project or a symlink. */
export interface FileRefusal {
  readonly error: "outside-project" | "not-a-file";
  readonly message: string;
}

/**
 * Resolves a `File` specifier written in `importerId`. Ids are opaque to the
 * checker, so a resolver may also answer package ids such as `pkg:<name>/<path>`.
 */
export type FileResolver = ((specifier: string, importerId: string) => FileSource | FileRefusal | undefined) & {
  /** Sibling files next to the target, as specifiers, for not-found suggestions. */
  readonly listSiblings?: (importerId: string, specifier: string) => readonly string[];
};

/** The PDF and image media types `File` holes accept in Stage 1. */
export const FILE_MEDIA_TYPES = ["application/pdf", "image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml"] as const;

const startsWith = (bytes: Uint8Array, prefix: readonly number[], at = 0) =>
  bytes.length >= at + prefix.length && prefix.every((byte, i) => bytes[at + i] === byte);
const ascii = (text: string) => [...text].map(c => c.charCodeAt(0));
const svgRoot = /^\uFEFF?\s*(<\?xml[^>]*\?>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>/]/i;

/** The media type of `bytes`, from their content; `.svg` must also name an SVG file. */
export function detectMediaType(bytes: Uint8Array, id: string): string {
  if (startsWith(bytes, ascii("%PDF-"))) return "application/pdf";
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(bytes, ascii("GIF87a")) || startsWith(bytes, ascii("GIF89a"))) return "image/gif";
  if (startsWith(bytes, ascii("RIFF")) && startsWith(bytes, ascii("WEBP"), 8)) return "image/webp";
  if (id.toLowerCase().endsWith(".svg")) {
    try {
      if (svgRoot.test(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, 4096)))) return "image/svg+xml";
    } catch { /* not UTF-8 */ }
  }
  return "application/octet-stream";
}

/** Metadata for bytes stored under `id`. */
export function fileSource(id: string, bytes: Uint8Array): FileSource {
  return { id, sha256: sha256Bytes(bytes), size: bytes.byteLength, mediaType: detectMediaType(bytes, id) };
}

/**
 * An in-memory resolver for browsers, Workers, and tests. Keys are
 * project-relative paths; a path that resolves above the project is refused.
 */
export function memoryFileResolver(
  files: Readonly<Record<string, Uint8Array | Omit<FileSource, "id">>>,
): FileResolver {
  const entries = new Map(Object.entries(files).map(([id, file]) => {
    const normalized = normalizeModuleId(id);
    return [normalized, file instanceof Uint8Array ? fileSource(normalized, file) : { ...file, id: normalized }] as const;
  }));
  return Object.assign(
    (specifier: string, importerId: string): FileSource | FileRefusal | undefined => {
      const id = relativeModuleId(specifier, normalizeModuleId(importerId));
      if (id === ".." || id.startsWith("../") || id.startsWith("/"))
        return { error: "outside-project", message: `${specifier} is outside the project.` };
      return entries.get(id);
    },
    {
      listSiblings(importerId: string, specifier: string): readonly string[] {
        const target = relativeModuleId(specifier, normalizeModuleId(importerId));
        const dir = target.slice(0, target.lastIndexOf("/") + 1);
        const prefix = specifier.slice(0, specifier.lastIndexOf("/") + 1);
        return [...entries.keys()].filter(id => id.startsWith(dir) && !id.slice(dir.length).includes("/"))
          .map(id => prefix + id.slice(dir.length)).sort();
      },
    },
  );
}

/** Files resolved while a resolver was active, keyed by id. */
export interface FileResolutionScope {
  readonly resolver: FileResolver;
  readonly resolved: Map<string, FileSource>;
  /** The file being checked, for syntax whose location does not name its source. */
  readonly importerId?: string | undefined;
}

let active: FileResolutionScope | undefined;

/**
 * Run synchronous checking or emitting work with `resolver` answering `File`
 * holes. Returns the work's result and every file it resolved.
 */
export function withFileResolver<T>(resolver: FileResolver | undefined, work: () => T, importerId?: string): { readonly value: T; readonly files: readonly FileSource[] } {
  if (!resolver) return { value: work(), files: [] };
  const previous = active;
  const scope: FileResolutionScope = { resolver, resolved: new Map(), importerId };
  active = scope;
  try {
    const value = work();
    return { value, files: [...scope.resolved.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0) };
  } finally {
    active = previous;
  }
}

/** The resolver for the current check, if the host supplied one. */
export function activeFileResolution(): FileResolutionScope | undefined {
  return active;
}
