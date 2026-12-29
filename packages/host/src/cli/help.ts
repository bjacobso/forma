export const usage = `Usage: forma <command>

Human commands:
  build --runExternalCode [-p <path>]  Build a trusted TypeScript project with Forma imports.
  build <file.lisp> --target effect-ts|blood
                                      Write generated source to stdout.
  repl --target effect-ts|blood       Start a local target session; :help lists commands.
  check <entry.lisp|entry.md> [--kernel] [--json]
                                      Typecheck a module graph (.lisp or literate .md).
                                      --kernel (experimental) re-checks elaborated core terms
                                      with the fail-closed kernel.
  run <entry.lisp|entry.md> [--unchecked] [--record <file>] [--replay <file>] [--allow-program-mismatch] [--json]
                                      Check, then print the evaluated value.
  test [paths...] [--json] [--filter <substring>] [--package <name-or-dir>]
       [--prelude <path>]... [--prelude-bundle <path>] [--no-prelude-check]
                                      Check and run independent Forma tests (auto-loads package preludes).
  fmt <files...> [--check] [--json]    Format in place (.lisp or fenced blocks in .md).
  repl [--prelude <file>]...          Start a typed, stateful REPL.
                                      :quit, :type <expr>, :reset
  describe <entry.lisp|entry.md | --prelude path> [--format md|json]
                                      Describe forms, functions, and types.
  explain <code> [--diagnostics <path>] [--prelude <path>] [--json]
                                      Explain a built-in or prelude diagnostic offline.
  store <init|status|branches|query|diff|export|import> ...
                                      Manage the content-addressed transactional store (.forma/store/).
                                      export supports --format lisp|md.
  assets <entry.lisp|entry.md> --out <dir> [--json]
                                      Check, then copy the files its File holes name, with assets.json.
  bundle-prelude --out <file> [--format ts|mjs|json|json.gz] [--prelude <path>]... [--module <path>]...
                 [--diagnostics <path>] [--name <name>] [--version <ver>] [--dir <dir>]
                 [--compress] [--unified] [--check] [--no-snapshot] [--json]
                                      Bundle preludes into a portable .ts, .mjs, or .json module.
  help                                Print this help.

Machine commands (JSON):
  file typecheck <entry.lisp>          Typecheck a module graph.
  file evaluate [--unchecked] <entry.lisp>
                                      Check, then evaluate (--unchecked skips checking).
  file declarations <entry.lisp>       List declarations and form application IR.
  file interface <entry.lisp>          Print module interfaces.
  schema <sources...> --out <dir> [--check]
                                      Generate data codecs, types, and JSON Schema.
  prelude check <sources...> [--dependency <source>] [--catalog <json>] [--out <md>]
                                      Check descriptors, docs, examples and diagnostic coverage.
                                      Emit reference Markdown inline or to --out on success.
  request ['<json>']                   Handle one JSON request (argument or stdin).
  daemon                              Handle one JSON request per stdin line.
  mcp                                 Serve structured agent tools over MCP stdio.
  lsp                                 Serve the language server over LSP stdio.
  abi-schema                          Print the JSON Schema of every request and response.
  add <name> <spec> | update [name] | verify | vendor
                                      Manage packages.
  version                             Print the version.

Human diagnostics go to stderr. --json prints a JSON response on stdout.
Check, run, test, fmt and file commands exit 1 on failure; usage errors exit 64.
`;
