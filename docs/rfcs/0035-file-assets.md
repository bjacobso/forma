# RFC 0035: File assets

| | |
| --- | --- |
| Status | Stage 1 implemented; Stages 2 and 3 proposed |
| Created | 2026-12-14 |
| Depends on | [RFC 0002](./0002-modules-and-packages.md) for relative resolution; [RFC 0016](./0016-host-call-journals.md) for program identity; [RFC 0017](./0017-diagnostic-catalog.md) for diagnostics |
| Scope | A `File` hole type, a host-supplied file resolver, file metadata in IR, and an asset manifest that lets a build ship the files |
| Direction | Stage 1 ships PDFs and images referenced from Forma source. General file typing (other media types, size limits, image dimensions) comes later. |

## Summary

A prelude can declare named assets today, and other forms can refer to them
through `Declares` and `Refers`. Forma never looks at the file itself. A path to
a missing file, a `../` path that leaves the project, and a PNG labelled
`application/pdf` all pass checking. Only the path string reaches the IR, the
generated TypeScript, prelude bundles, package hashes, and playground snapshots,
so no build can ship the file.

This RFC adds a built-in `File` hole type and an optional host `fileResolver`,
shaped like the existing `ModuleResolver`. The checker resolves a `File` hole
relative to the file that wrote it, asks the host for the file's identity and
metadata, and projects that metadata into the IR. Emit results list every
resolved file in an asset manifest, and the Node adapter and CLI copy those
files next to the emitted output. The checker never reads bytes itself.

Stage 1 targets PDFs and images, the formats that consumer DSLs need first.

## What works today

This prelude checks on main (`fe8942a`), loaded with `createLanguage({ preludes })`:

```lisp
(type MediaType (Union "application/pdf" "image/png" "image/jpeg" "image/svg+xml"))
(type AssetIR
  {:kind "Asset" :name Symbol :path String :media-type MediaType :alt (Option String)})

(form (asset name path {:keys [media-type alt]})
  :types {:name (Declares Asset)
          :path (String :pattern "^\\./[A-Za-z0-9_./-]+$")
          :media-type MediaType
          :alt (Option String)}
  :ir AssetIR
  {:kind "Asset" :name name :path path :media-type media-type :alt alt})

(type DocumentIR {:kind "Document" :name Symbol :title String :file Symbol})
(form (document name title {:keys [file]})
  :types {:name (Declares Document) :title String :file (Refers Asset)}
  :ir DocumentIR
  :check (fn [{:keys [file]}]
    (if (= (declaration-hole file :media-type) "application/pdf")
      []
      [{:severity :error :code "document/not-pdf"
        :message (str "Asset " file " is not a PDF.") :slot :file}]))
  {:kind "Document" :name name :title title :file file})
```

The checker reports an unknown asset name with a suggestion, a reference to the
wrong kind of declaration, a media type outside the union, a path that fails the
pattern, and a PNG asset used where `document` requires a PDF. It accepts
`"./files/does-not-exist.pdf"`, `"./../../../etc/passwd"`, and a PNG declared as
`application/pdf`, because the `media-type` hole is only the author's claim.

## Why the checker cannot do this today

- Form hooks run with pure builtins. The `hostedMetaBuiltins` factory adds host
  builtins, but it receives no source id, so a hook cannot resolve a path
  relative to the file that wrote it, and `createLanguage` does not expose it.
  `createLanguage` capabilities run only during evaluation; checks never evaluate.
- Relative resolution exists only for modules. `ModuleResolver(specifier,
  importerId)` returns text source, and nothing else uses it.
- No hole type, IR field, or builtin carries a file's size, content type, or hash.
- `PreludeBundle` holds `{ id, source }` text. `packageFiles` hashes only `.lisp`,
  `forma.json`, and `package.json` as UTF-8 and rejects other files in `vendor/`.
  The playground's v2 snapshot stores text files under a 128 KB cap.
- `:emit` has no constructor that refers to a file per declaration.

A hook that read the filesystem directly would also break RFC 0016: the read
would not be journaled, cached hook programs and prelude snapshots would go
stale, and browsers and Workers have no filesystem.

## Proposal

### The `File` hole type

A form declares a file-path hole with `File` and the media types it accepts:

```lisp
(form (asset name path {:keys [alt]})
  "Declare a PDF or image shipped with the program."
  :types {:name (Declares Asset)
          :path (File :media-types ["application/pdf" "image/png" "image/jpeg"
                                    "image/gif" "image/webp" "image/svg+xml"])
          :alt (Option String)}
  :ir {:kind "Asset" :name Symbol :file FileRef :alt (Option String)}
  {:kind "Asset" :name name :file path :alt alt})
```

Authors write a string literal relative to their own file:

```lisp
(asset w4-pdf "./files/w4.pdf")
(asset logo "./img/logo.png" :alt "Acme logo")
```

`(File)` with no options accepts the Stage 1 set: `application/pdf`,
`image/png`, `image/jpeg`, `image/gif`, `image/webp`, and `image/svg+xml`.
`:media-types` narrows that set. Other media types are Stage 3.

The hole's value in hooks and in the projected IR is a `FileRef` record, a
built-in type alias:

```lisp
(type FileRef
  {:path String                  ; as the author wrote it
   :id (Option String)           ; resolver id, normalized
   :sha256 (Option String)       ; hex digest of the bytes
   :size (Option Int)            ; bytes
   :media-type (Option String)}) ; detected by the resolver, not claimed by the author
```

Every field except `:path` is absent when no resolver is supplied. An author
type named `FileRef` takes precedence over the built-in one.

A `:check` hook can then compare real metadata, for example
`(= (get file :media-type) "application/pdf")`, and a `Refers` hole can reach it
through `declaration-hole`, which reads a `File` hole as its `FileRef`. This
also works for declarations in file modules and for imported declarations. Media type no longer needs its own hole.

### The file resolver

Hosts supply a synchronous resolver beside the module resolver:

```ts
export interface FileSource {
  readonly id: string;          // normalized, project-relative
  readonly sha256: string;
  readonly size: number;
  readonly mediaType: string;   // detected from content
}
export interface FileRefusal {
  readonly error: "outside-project" | "not-a-file";
  readonly message: string;
}
export type FileResolver = ((specifier: string, importerId: string) => FileSource | FileRefusal | undefined) & {
  readonly listSiblings?: (importerId: string, specifier: string) => readonly string[];
};
```

It goes on `LanguageOptions.fileResolver` for `createLanguage`, and on
`configureSession` for hosts that drive `TsLanguageHost` directly. Resolution reuses `relativeModuleId`, so a
`File` path resolves exactly as an `import` does. Specifiers must start with `./`
or `../`; the checker rejects absolute paths, URLs, and backslashes before it
calls the resolver.

Each check or emit asks the resolver again and treats the answers as input,
like module source. The resolver, not the checker, opens the file. Forma
provides two resolvers:

- `nodeFileResolver(root, packages?)` in `@forma-language/forma/node`, used by
  the CLI with the nearest Forma project (else `package.json`) as the root. It
  refuses symlinks, directories, and any path that resolves outside `root`,
  hashes the bytes, and detects the media type from content: `%PDF-` for PDF,
  the PNG, JPEG, GIF, and WebP signatures, and for SVG a `.svg` name with an
  `<svg` root element in UTF-8 text. Ids are root-relative. A `File` hole
  written inside an installed package (`pkg:<name>/<path>`) resolves inside
  that package's directory and keeps a `pkg:` id, so a package can ship its
  own PDFs.
- `memoryFileResolver(files)` for browsers, Workers, and tests, over a map from
  project-relative path to bytes or to precomputed metadata.

Without a resolver, a `File` hole accepts any relative string literal and
projects a `FileRef` with only `:path`. Checking stays usable in hosts that
have no files.

### Diagnostics

All are reported at the string literal the author wrote:

| Code | When |
| --- | --- |
| `file/not-found` | The resolver finds no file, or refuses a symlink or directory; suggests the closest sibling from `listSiblings` with a fix |
| `file/outside-project` | The normalized path leaves the project root |
| `file/media-type` | The detected media type is not in the hole's `:media-types`; details include `expected` and `actual` |
| `file/invalid-path` | Not starting with `./` or `../`, a URL, or a backslash; reported with or without a resolver |

### Program identity

Resolved files become part of the program, as sources are:

- `sessionInfo` reports the files the latest check or emit resolved, with
  their digests, beside source hashes. `createLanguage` check results carry
  the same list as `assets`.
- The RFC 0016 journal header gains `program.assets: { id, sha256 }[]` when
  the program resolved files. Replay refuses a journal whose asset digests
  differ, as it does for sources.

### Shipping the files

`emit` and `emitMany` results gain an asset manifest:

```ts
readonly assets: readonly { readonly id: string; readonly sha256: string;
                            readonly size: number; readonly mediaType: string }[];
```

It lists every file reached through a `File` hole in the emitted declarations,
deduplicated by id. The manifest carries metadata, never bytes, so artifacts
and contract hashes stay small.

The CLI gains one command, `forma assets <entry.lisp> --out <dir>`. It checks
the module graph, copies each manifest entry into `<dir>/<id>`, keeping its
relative path (package files go under `<dir>/pkg/<name>/`), and writes
`<dir>/assets.json` with the manifest. `forma check`, `run`, and the `file`
commands resolve `File` holes the same way.
`file declarations` includes the same manifest in its JSON response. Consumers that bundle their
own output read the manifest and copy or upload the files themselves. Stage 1
adds nothing else to the output formats.

## Stages

1. **PDFs and images.** The `File` hole, `FileRef`, `FileResolver`, the Node and
   memory resolvers, the diagnostics above, program identity, the emit asset
   manifest, and `forma assets`. This is enough to declare PDFs and images, refer to
   them by name, and ship them with a build.
2. **Portable bundles.** An asset section in `PreludeBundle` for files a prelude
   itself ships, with bytes stored by digest outside the JSON; byte hashing of
   declared asset files in `packageFiles` and `forma.lock`; a binary side table
   in the playground snapshot keyed by digest, with its own size limit; and a
   `ts/asset` emit constructor producing
   `new URL("./files/w4.pdf", import.meta.url)` so bundlers such as Vite include
   the file.
3. **General file typing.** Media types beyond the Stage 1 set, `:max-size`,
   image dimensions and page counts as resolver-supplied metadata, and
   refinements over `FileRef` fields in hole types.

## Alternatives considered

- **A host builtin such as `(file/exists? path)` callable from hooks.** Smaller,
  but the hook does not know its importing file and the read is not journaled,
  so every prelude would re-solve resolution and determinism.
- **Embedding bytes as base64 in IR.** Self-contained, but one PDF would inflate
  every artifact and contract hash and exceed the playground's 128 KB cap.
- **A prelude convention checked after emit.** Works today with no Forma change:
  the consumer's build reads `Asset` payloads and checks paths at the span in
  `syntax.holes.path[0].span`. Each consumer would write its own resolution,
  escape checks, and diagnostics, and none of it would reach the language
  server, the playground, or journals.

## Validation

`packages/host/test/file-assets.test.ts` covers:

- a PDF and a PNG resolved relative to a file in a subdirectory, and the same
  path from a file elsewhere resolving to a different id;
- a missing file with a sibling suggestion, and a `../` path that leaves the
  project root;
- a PNG renamed to `.pdf`, rejected by a PDF-only hole on its detected type;
- an SVG accepted, and a `.svg` file that is not SVG rejected;
- a symlink refused by the Node resolver;
- no resolver: no diagnostic and a `FileRef` with only `:path`;
- a `Refers` hole whose `:check` reads `:media-type` through `declaration-hole`;
- the emit manifest deduplicating two declarations of the same file;
- a changed file changing `sessionInfo` and making replay refuse an older
  journal;
- a PDF shipped inside an installed Forma package, referenced from the app;
- the checker performing no filesystem access when given a memory resolver.

## Non-goals

Stage 1 does not fetch remote URLs, transform files (resizing, PDF
linearization), serve files, or add a general file I/O API to programs. Runtime
evaluation still reaches files only through granted capabilities.
