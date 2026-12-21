# Releases

Run `pnpm changeset` for changes that affect the public distribution. Select
`@forma-language/forma` for language changes, including changes to private
implementation workspaces. Select `@forma-language/vite` for the optional
Vite plugin. Choose a version bump and a short user-facing summary for each
affected package. Commit the generated Markdown file with the implementation.

Include only public packages in a changeset's frontmatter. Private workspaces,
including the engine, host, editor, server and website, are excluded from versioning; mixing
them with public packages prevents Changesets from creating a release plan.
Start a breaking entry with `**Breaking:**` and say what consumers must change.
Run `pnpm check:changesets` to validate the release plan. CI runs this validation
on ordinary pull requests before merge. Changesets consumes the release notes
when it creates the version PR, so that PR and checks on `main` run
`pnpm check` without requiring another changeset.
Changesets compares against `origin/main`, so CI fetches full history before
checking the release plan. Local checkouts should also have an up-to-date
`origin/main` reference.

The Release workflow opens a version PR. Merging that PR publishes the changed
packages after release checks pass. Private workspaces are neither versioned nor
published. See `docs/publishing.md` for first-publish setup and verification.
