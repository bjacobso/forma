import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, readdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkReleaseVersionDocs } from "./sync-release-version.mjs";

const root = resolve(import.meta.dirname, "..");
const expected = ["@forma-language/forma"];
const publicNames = [];
for (const directory of await readdir(join(root, "packages"))) {
  const pkg = JSON.parse(await readFile(join(root, "packages", directory, "package.json"), "utf8"));
  if (!pkg.private) {
    assert.equal(pkg.name, "@forma-language/" + directory);
    publicNames.push(pkg.name);
  }
}
assert.deepEqual(publicNames.sort(), expected);
const config = JSON.parse(await readFile(join(root, ".changeset/config.json"), "utf8"));
assert.deepEqual(config.privatePackages, { version: false, tag: false });
assert.deepEqual(config.ignore, []);
const notes = (await readdir(join(root, ".changeset"))).filter(name => name.endsWith(".md") && name !== "README.md");
if (notes.length === 0) {
  // A prepared release has consumed its notes. Changesets status rejects this
  // legitimate state while files differ from main, before writing its plan.
  for (const name of expected) {
    const directory = join(root, "packages", name.split("/")[1]);
    const manifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
    const changelog = await readFile(join(directory, "CHANGELOG.md"), "utf8");
    assert(changelog.includes(`\n## ${manifest.version}\n`), `${name} versioned release must have a changelog entry`);
    console.log(`Changesets: ${name} ${manifest.version} prepared in changelog`);
  }
} else {
  const temporary = await mkdtemp(join(tmpdir(), "forma-plan-"));
  try {
    const output = join(temporary, "status.json");
    execFileSync("pnpm", ["exec", "changeset", "status", `--output=${output}`], { cwd: root, stdio: "pipe" });
    const plan = JSON.parse(await readFile(output, "utf8"));
    const privateConsumers = new Map([
      ["@forma-language/website", "apps/website/package.json"],
      ["@forma-language/vite", "packages/vite/package.json"],
    ]);
    for (const release of plan.releases) {
      if (expected.includes(release.name)) continue;
      // Changesets lists private workspaces that depend on @forma-language/forma.
      // Only a no-op dependency refresh of those private packages is allowed.
      const manifestPath = privateConsumers.get(release.name);
      assert(manifestPath, `unexpected release ${release.name}`);
      const consumer = JSON.parse(await readFile(join(root, manifestPath), "utf8"));
      assert.equal(consumer.private, true);
      assert.equal(release.type, "none");
      assert.equal(release.oldVersion, consumer.version);
      assert.equal(release.newVersion, consumer.version);
      assert.deepEqual(release.changesets, []);
    }
    for (const changeset of plan.changesets) {
      for (const release of changeset.releases) assert(expected.includes(release.name), release.name);
    }
    console.log("Changesets: only the Forma distribution is eligible");
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
// The release PR gets no CI; select-mode runs this before publishing.
const versionProblems = await checkReleaseVersionDocs();
assert.deepEqual(versionProblems, [], `Release version docs are out of sync; run node scripts/sync-release-version.mjs\n${versionProblems.join("\n")}`);
