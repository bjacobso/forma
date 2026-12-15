import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  REPORT_SCHEMA_VERSION,
  EVIDENCE_GRADES,
  VOLATILE_FIELD_NAMES,
  computeEvidenceHash,
  validateReport,
} from "./schema.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

function loadFixture(name) {
  return JSON.parse(readFileSync(join(__dirname, name), "utf8"));
}

describe("RFC 0032 dual-interpretation report schema", () => {
  it("accepts the minimal valid report fixture", () => {
    const report = loadFixture("valid-report.fixture.json");
    assert.equal(report.fixture, true, "fixture must be explicitly marked");
    assert.equal(report.schemaVersion, REPORT_SCHEMA_VERSION);

    const result = validateReport(report);
    assert.equal(result.ok, true, `Expected valid report, got errors: ${JSON.stringify(result.errors)}`);
    assert.equal(result.errors.length, 0);
    assert.equal(result.computedEvidenceHash, report.evidenceHash);
  });

  it("excludes volatile fields from canonical semantic identity", () => {
    const report = loadFixture("valid-report.fixture.json");
    const hashBefore = computeEvidenceHash(report);

    const mutated = structuredClone(report);
    mutated.volatile = {
      timestamp: "2099-01-01T00:00:00.000Z",
      elapsedMs: 999999,
      runDir: "/tmp/some/other/machine/path",
      hostMachine: "different-host",
    };

    const hashAfter = computeEvidenceHash(mutated);
    assert.equal(hashAfter, hashBefore);
    const result = validateReport(mutated);
    assert.equal(result.ok, true, `Volatile changes must not invalidate report: ${JSON.stringify(result.errors)}`);
  });

  it("changes canonical identity and fails validation when a semantic field is tampered", () => {
    const report = loadFixture("valid-report.fixture.json");
    const tampered = structuredClone(report);
    tampered.domain.gridCases = 349;

    assert.notEqual(computeEvidenceHash(tampered), report.evidenceHash);
    const result = validateReport(tampered);
    assert.equal(result.ok, false);
    assert.ok(
      result.errors.some((e) => e.code === "EVIDENCE_HASH_MISMATCH"),
      `Expected EVIDENCE_HASH_MISMATCH, got: ${JSON.stringify(result.errors)}`,
    );
  });

  it("rejects test fixtures when requireLiveEvidence is enabled", () => {
    const report = loadFixture("valid-report.fixture.json");
    const result = validateReport(report, { requireLiveEvidence: true });
    assert.equal(result.ok, false);
    assert.ok(
      result.errors.some((e) => e.code === "FIXTURE_NOT_ALLOWED"),
      `Expected FIXTURE_NOT_ALLOWED, got: ${JSON.stringify(result.errors)}`,
    );
  });

  it("rejects stale source hashes when expectedSources are pinned", () => {
    const report = loadFixture("valid-report.fixture.json");
    const result = validateReport(report, {
      expectedSources: {
        transitionHash: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
      },
    });
    assert.equal(result.ok, false);
    assert.ok(
      result.errors.some((e) => e.code === "STALE_SOURCE_HASH"),
      `Expected STALE_SOURCE_HASH, got: ${JSON.stringify(result.errors)}`,
    );
  });

  const invalidCases = [
    {
      file: "invalid-missing-evidence-hash.fixture.json",
      expectedCode: "MISSING_EVIDENCE_HASH",
    },
    {
      file: "invalid-empty-evidence.fixture.json",
      expectedCode: "EMPTY_EVIDENCE",
    },
    {
      file: "invalid-contradictory-evidence.fixture.json",
      expectedCode: "CONTRADICTORY_EVIDENCE",
    },
    {
      file: "invalid-volatile-in-identity.fixture.json",
      expectedCode: "VOLATILE_IN_CANONICAL_PAYLOAD",
    },
    {
      file: "invalid-unknown-grade.fixture.json",
      expectedCode: "UNKNOWN_EVIDENCE_GRADE",
    },
    {
      file: "invalid-stale-source-hash.fixture.json",
      expectedCode: "APPROVAL_HASH_MISMATCH",
    },
    {
      file: "invalid-unrevalidated-counterexample.fixture.json",
      expectedCode: "UNREVALIDATED_COUNTEREXAMPLE",
    },
  ];

  for (const { file, expectedCode } of invalidCases) {
    it(`rejects ${file} with ${expectedCode}`, () => {
      const fixture = loadFixture(file);
      assert.equal(fixture.fixture, true, `${file} must be explicitly marked as a test fixture`);
      const result = validateReport(fixture);
      assert.equal(result.ok, false, `Expected ${file} to fail validation`);
      assert.ok(
        result.errors.some((e) => e.code === expectedCode),
        `Expected error code ${expectedCode} for ${file}, got: ${JSON.stringify(result.errors)}`,
      );
    });
  }

  it("exports the canonical evidence grades and volatile field list", () => {
    assert.ok(EVIDENCE_GRADES.includes("sampled-agreement"));
    assert.ok(EVIDENCE_GRADES.includes("z3-unsat"));
    assert.ok(EVIDENCE_GRADES.includes("lean-checked"));
    assert.ok(EVIDENCE_GRADES.includes("replayed-counterexample"));
    assert.ok(EVIDENCE_GRADES.includes("replayed-witness"));
    assert.ok(EVIDENCE_GRADES.includes("unknown"));
    assert.ok(EVIDENCE_GRADES.includes("unsupported"));
    assert.ok(EVIDENCE_GRADES.includes("timeout"));
    assert.ok(EVIDENCE_GRADES.includes("unavailable"));
    assert.ok(VOLATILE_FIELD_NAMES.includes("timestamp"));
    assert.ok(VOLATILE_FIELD_NAMES.includes("elapsedMs"));
    assert.ok(VOLATILE_FIELD_NAMES.includes("absolutePath"));
  });
});
