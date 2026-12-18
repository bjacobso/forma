/**
 * Reader snippets for other sites on this origin, such as the docs' Forma code
 * blocks. Built to the stable path /playground/reader-embed.js; the reader,
 * its styles, and its shared analysis worker load on the first mount.
 */
import type { MountOptions } from "./mount";
import type { RepairPlan } from "@forma-language/core/diagnostic";
import type { LiterateDocumentSnapshot } from "./literate";

export type { MountOptions, LiterateDocumentSnapshot };

export async function mountSnippet(element: HTMLElement, options: MountOptions): Promise<() => void> {
  const { mountSnippet: mount } = await import("./mount");
  return mount(element, options);
}

export async function analyzeLiterateDocument(
  markdown: string,
  fileId?: string,
): Promise<LiterateDocumentSnapshot> {
  const { analyzeLiterateDocument: run } = await import("./literate");
  return run(markdown, fileId);
}

export async function spliceLiterateBlock(
  markdown: string,
  blockIndex: number,
  code: string,
): Promise<string> {
  const { spliceLiterateBlock: splice } = await import("./literate");
  return splice(markdown, blockIndex, code);
}

export async function spliceLiterateBlocks(
  markdown: string,
  updates: readonly { readonly blockIndex: number; readonly code: string }[],
): Promise<string> {
  const { spliceLiterateBlocks: splice } = await import("./literate");
  return splice(markdown, updates);
}

export async function runLiterateEffect(
  markdown: string,
  cleared?: boolean,
  worker?: string,
) {
  const { runLiterateEffect: run } = await import("./literate");
  return run(markdown, cleared, worker);
}

export async function applyLiterateBlockRepair(
  markdown: string,
  blockIndex: number,
  repair: RepairPlan,
): Promise<{ readonly ok: boolean; readonly markdown: string }> {
  const { applyLiterateBlockRepair: apply } = await import("./literate");
  return apply(markdown, blockIndex, repair);
}
