import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ValueProjection } from "@forma-language/host/types";
import type { FixtureSourceModule } from "./expense-oracle.js";

export type ShippingTier = "standard" | "express";
export type ShippingRevisionId = "base" | "raised-threshold";

export interface ShippingCase {
  readonly id: string;
  readonly tier: ShippingTier;
  readonly subtotalCents: number;
  readonly args: readonly [
    { readonly kind: "int"; readonly value: number },
    { readonly kind: "string"; readonly value: ShippingTier },
  ];
}

export interface ShippingQuoteRow {
  readonly freeShipping: boolean;
  readonly shippingCents: number;
  readonly totalCents: number;
}

export interface ShippingDiffEntry {
  readonly caseId: string;
  readonly tier: ShippingTier;
  readonly subtotalCents: number;
  readonly left: ShippingQuoteRow;
  readonly right: ShippingQuoteRow;
}

export const SHIPPING_TIERS: readonly ShippingTier[] = ["standard", "express"];
export const SHIPPING_SUBTOTALS_CENTS: readonly number[] = [4999, 5000, 7499, 7500, 7501];

export const SHIPPING_RULES_PATH = resolve(import.meta.dirname, "./shipping/rules.lisp");
export const SHIPPING_QUOTE_PATH = resolve(import.meta.dirname, "./shipping/quote.lisp");

const SHIPPING_THRESHOLD_BASE = "(>= subtotal-cents 5000)";
const SHIPPING_THRESHOLD_RAISED = "(>= subtotal-cents 7500)";

export function loadShippingRulesBaseSource(): string {
  return readFileSync(SHIPPING_RULES_PATH, "utf8");
}

export function loadShippingQuoteSource(): string {
  return readFileSync(SHIPPING_QUOTE_PATH, "utf8");
}

export function buildShippingRulesRaisedSource(baseRules = loadShippingRulesBaseSource()): string {
  const occurrences = baseRules.split(SHIPPING_THRESHOLD_BASE).length - 1;
  if (occurrences !== 1) {
    throw new Error(`Expected exactly 1 threshold in shipping/rules.lisp, found ${occurrences}`);
  }
  return baseRules.replace(SHIPPING_THRESHOLD_BASE, SHIPPING_THRESHOLD_RAISED);
}

/**
 * Second-domain fixture graph where ONLY the imported helper (`rules.lisp`) changes;
 * the observed entry module (`quote.lisp`) is byte-for-byte untouched.
 */
export function loadShippingGraph(revision: ShippingRevisionId): readonly FixtureSourceModule[] {
  const baseRules = loadShippingRulesBaseSource();
  const rulesSource =
    revision === "base" ? baseRules : buildShippingRulesRaisedSource(baseRules);
  return [
    { kind: "source", sourceId: "rules.lisp", source: rulesSource },
    { kind: "source", sourceId: "quote.lisp", source: loadShippingQuoteSource() },
  ];
}

export function shippingCaseId(tier: ShippingTier, subtotalCents: number): string {
  return `${tier}:${subtotalCents}`;
}

export function createShippingCases(): readonly ShippingCase[] {
  const cases: ShippingCase[] = [];
  for (const tier of SHIPPING_TIERS) {
    for (const subtotalCents of SHIPPING_SUBTOTALS_CENTS) {
      cases.push({
        id: shippingCaseId(tier, subtotalCents),
        tier,
        subtotalCents,
        args: [
          { kind: "int", value: subtotalCents },
          { kind: "string", value: tier },
        ],
      });
    }
  }
  return cases;
}

/**
 * Hand-reviewed expected rows for the shipping domain.
 * Base: standard >= 5000 is free (fee 0), else standard fee 500, express fee 1500.
 * Raised-threshold: standard >= 7500 is free (fee 0), else standard fee 500, express fee 1500.
 */
export const SHIPPING_EXPECTED_ROWS: Readonly<
  Record<ShippingRevisionId, Readonly<Record<string, ShippingQuoteRow>>>
> = {
  base: {
    "standard:4999": { freeShipping: false, shippingCents: 500, totalCents: 5499 },
    "standard:5000": { freeShipping: true, shippingCents: 0, totalCents: 5000 },
    "standard:7499": { freeShipping: true, shippingCents: 0, totalCents: 7499 },
    "standard:7500": { freeShipping: true, shippingCents: 0, totalCents: 7500 },
    "standard:7501": { freeShipping: true, shippingCents: 0, totalCents: 7501 },
    "express:4999": { freeShipping: false, shippingCents: 1500, totalCents: 6499 },
    "express:5000": { freeShipping: false, shippingCents: 1500, totalCents: 6500 },
    "express:7499": { freeShipping: false, shippingCents: 1500, totalCents: 8999 },
    "express:7500": { freeShipping: false, shippingCents: 1500, totalCents: 9000 },
    "express:7501": { freeShipping: false, shippingCents: 1500, totalCents: 9001 },
  },
  "raised-threshold": {
    "standard:4999": { freeShipping: false, shippingCents: 500, totalCents: 5499 },
    "standard:5000": { freeShipping: false, shippingCents: 500, totalCents: 5500 },
    "standard:7499": { freeShipping: false, shippingCents: 500, totalCents: 7999 },
    "standard:7500": { freeShipping: true, shippingCents: 0, totalCents: 7500 },
    "standard:7501": { freeShipping: true, shippingCents: 0, totalCents: 7501 },
    "express:4999": { freeShipping: false, shippingCents: 1500, totalCents: 6499 },
    "express:5000": { freeShipping: false, shippingCents: 1500, totalCents: 6500 },
    "express:7499": { freeShipping: false, shippingCents: 1500, totalCents: 8999 },
    "express:7500": { freeShipping: false, shippingCents: 1500, totalCents: 9000 },
    "express:7501": { freeShipping: false, shippingCents: 1500, totalCents: 9001 },
  },
};

export const SHIPPING_EXPECTED_CHANGED_CASE_IDS: readonly string[] = [
  "standard:5000",
  "standard:7499",
];

export function shippingRowsEqual(a: ShippingQuoteRow, b: ShippingQuoteRow): boolean {
  return (
    a.freeShipping === b.freeShipping &&
    a.shippingCents === b.shippingCents &&
    a.totalCents === b.totalCents
  );
}

export function diffShippingRows(
  cases: readonly ShippingCase[],
  leftRows: Readonly<Record<string, ShippingQuoteRow>>,
  rightRows: Readonly<Record<string, ShippingQuoteRow>>,
): readonly ShippingDiffEntry[] {
  const diffs: ShippingDiffEntry[] = [];
  for (const c of cases) {
    const left = leftRows[c.id];
    const right = rightRows[c.id];
    if (!left || !right) {
      throw new Error(`Missing shipping row for case ${c.id}`);
    }
    if (!shippingRowsEqual(left, right)) {
      diffs.push({
        caseId: c.id,
        tier: c.tier,
        subtotalCents: c.subtotalCents,
        left,
        right,
      });
    }
  }
  return diffs;
}

export function decodeShippingQuote(value: ValueProjection): ShippingQuoteRow {
  if (value.kind !== "map") {
    throw new Error(`Expected ShippingQuote map, got ${value.kind}`);
  }
  const fields = new Map<string, ValueProjection>();
  for (const entry of value.entries) {
    if (entry.key.kind !== "keyword") {
      throw new Error(`Expected keyword key in ShippingQuote, got ${entry.key.kind}`);
    }
    fields.set(entry.key.value, entry.value);
  }
  const freeVal = fields.get(":free-shipping");
  const feeVal = fields.get(":shipping-cents");
  const totalVal = fields.get(":total-cents");
  if (!freeVal || freeVal.kind !== "bool") {
    throw new Error(`Expected bool for :free-shipping, got ${freeVal?.kind ?? "missing"}`);
  }
  if (!feeVal || feeVal.kind !== "int") {
    throw new Error(`Expected int for :shipping-cents, got ${feeVal?.kind ?? "missing"}`);
  }
  if (!totalVal || totalVal.kind !== "int") {
    throw new Error(`Expected int for :total-cents, got ${totalVal?.kind ?? "missing"}`);
  }
  return {
    freeShipping: freeVal.value,
    shippingCents: feeVal.value,
    totalCents: totalVal.value,
  };
}
