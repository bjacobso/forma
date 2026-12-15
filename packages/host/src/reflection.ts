import * as Modules from "@forma-language/core/modules";
import * as Editor from "@forma-language/core/editor";
import { buildSessionDefinitionIndex, type IndexedSourceDocument } from "./store-queries.js";
import type { StoreQuerySourceInput, SymbolDefinition, SymbolIndexRequest, SymbolReference } from "./types.js";
import { type TsSession, HostSessions } from "./sessions.js";

export function sessionIndexedDocuments(session: TsSession): IndexedSourceDocument[] {
  const documents: IndexedSourceDocument[] = [];
  const seen = new Set<string>();
  for (const source of session.language.orderedSources()) {
    if (!seen.has(source.id)) {
      seen.add(source.id);
      documents.push({ id: source.id, source: source.text });
    }
  }
  return documents;
}

export function definitionIndex(sessions: HostSessions, request: StoreQuerySourceInput) {
  const documents = request.sessionId
    ? sessionIndexedDocuments(sessions.require(request.sessionId))
    : [];
  if (request.source !== undefined) {
    const id = request.sourceId ?? "source";
    const existingIndex = documents.findIndex((doc) => doc.id === id);
    if (existingIndex >= 0) documents[existingIndex] = { id, source: request.source };
    else documents.push({ id, source: request.source });
  }
  return buildSessionDefinitionIndex(documents);
}

export function indexSymbols(sessions: HostSessions, request: SymbolIndexRequest): Editor.SymbolIndex {
  const sourceId = request.sourceId ?? "source";
  const session = request.sessionId ? sessions.require(request.sessionId) : undefined;
  const documents: Editor.SymbolDocument[] = [
    ...(session?.language.orderedSources() ?? [])
      .filter((source) => source.id !== sourceId)
      .map((source) => ({ sourceId: source.id, source: source.text })),
    ...(request.documents ?? [])
      .filter((document) => document.sourceId !== sourceId)
      .map((document) => ({
        sourceId: document.sourceId,
        source: document.source,
        ...(document.identity ? { identity: document.identity } : {}),
      })),
    {
      sourceId,
      source: request.source,
      ...(request.identity ? { identity: request.identity } : {}),
    },
  ];
  return Editor.indexSymbols(documents, {
    moduleSourceIds: session ? [
      ...session.language.orderedSources("source").map((source) => source.id),
      ...(session.language.orderedSources("source").length > 0 || Modules.hasTopLevelModuleForms(request.source) ? [sourceId] : []),
    ] : undefined,
  });
}

export function hostSpan(sourceId: string, span: { readonly start: number; readonly end: number }) {
  return { sourceId, startOffset: span.start, endOffset: span.end };
}

export function definitionProjection(definition: Editor.SymbolDefinition): SymbolDefinition {
  const { sourceId, span, ...rest } = definition;
  return { ...rest, span: hostSpan(sourceId, span) };
}

export function referenceProjection(reference: Editor.SymbolReference): SymbolReference {
  const { sourceId, span, ...rest } = reference;
  return { ...rest, span: hostSpan(sourceId, span) };
}
