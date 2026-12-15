import * as Modules from "@forma-language/core/modules";
import { Effect } from "effect";
import * as Lsp from "@forma-language/core/lsp";
import * as Reader from "@forma-language/core/reader";
import * as Engine from "@forma-language/core/engine";
import type {
  EditorAnalysisRequest,
  EditorAnalysisResult,
  EditorTypedSpan,
  Span,
  SyntaxTreeProjection,
} from "./types.js";
import { type HostSessions, sessionModuleGraph } from "./sessions.js";
import { hostSpan } from "./reflection.js";

export async function analyzeEditorUnlocated(sessions: HostSessions, request: EditorAnalysisRequest): Promise<EditorAnalysisResult> {
  const sourceId = request.sourceId ?? "source";
  const parse = editorParseProjection(sourceId, request.source);
  const session = request.sessionId ? sessions.require(request.sessionId) : undefined;
  try {
    Engine.validateHostTypes({hostBuiltins:request.hostBuiltins ?? session?.hostBuiltins, typePolicy:request.typePolicy ?? session?.typePolicy}, request.source);
  } catch (error) {
    return {sourceId, success:false, parse, typedSpans:[], errors:[], diagnostics:[Engine.diagnosticFromUnknown(error,"typecheck",sourceId)]};
  }
  if (session && (session.language.projects.length || Modules.hasTopLevelModuleForms(request.source))) {
    try {
      const graph = sessionModuleGraph(session, { sessionId: request.sessionId!, sourceId, source: request.source });
      const checked = Modules.checkModuleGraph(graph, {
        ...Engine.moduleCheckOptions({ session: session.language, source: request.source,
          hostBuiltins: request.hostBuiltins ?? session.hostBuiltins,
          typePolicy: request.typePolicy ?? session.typePolicy }),
        editor: true,
      });
      const display = Modules.moduleResultDisplay(checked, graph.entry);
      return {
        sourceId,
        success: checked.ok,
        parse,
        ...(checked.ok ? { resultTypeDisplay: display, resultType: Engine.typeProjection(display) } : {}),
        typedSpans: projectEditorTypedSpans(
          sourceId,
          request.source,
          checked.mechanics,
          checked.typedSpans.get(graph.entry) ?? [],
          graph.entry,
        ),
        errors: [],
        diagnostics: checked.diagnostics,
      };
    } catch (error) {
      const diagnostics = error instanceof Modules.ModuleError ? [...error.diagnostics]
        : [Engine.diagnosticFromUnknown(error, "typecheck", sourceId)];
      return { sourceId, success: false, parse, typedSpans: [], errors: [], diagnostics };
    }
  }
  const inferOptions = Engine.typeInferOptions({
    hostBuiltins: request.hostBuiltins ?? session?.hostBuiltins,
    typePolicy: request.typePolicy ?? session?.typePolicy,
  });
  const scope = session?.language.scope;
  const lspResult = await Effect.runPromise(Lsp.analyzeLsp(request.source, {
    sourceId,
    inferOptions: { ...inferOptions, ...(scope?.inferenceState ? {initialState:scope.inferenceState} : {}) },
    ...(scope ? {
      initialEnv: scope.typeEnv,
      macroEnv: scope.macroEnv,
      mechanicsContext: scope.mechanicsSources ?? [],
      ...(scope.formProvider ? {dslProvider:scope.formProvider} : {}),
    } : {}),
  }));
  return {
    sourceId,
    success: lspResult.success,
    ...(lspResult.resultTypeString
      ? {
          resultTypeDisplay: lspResult.resultTypeString,
          resultType: Engine.typeProjection(lspResult.resultTypeString),
        }
      : {}),
    typedSpans: projectEditorTypedSpans(sourceId, request.source, lspResult.mechanics, lspResult.typedSpans),
    errors: lspResult.errors.map((error) => ({
      message: error.message,
      ...(error.details ? {details:error.details} : {}),
      ...(error.help ? {help:error.help} : {}),
      ...(error.related ? {related:error.related} : {}),
      ...(error.fix ? {fix:error.fix} : {}),
      ...(error.span
        ? {
            span: {
              sourceId,
              startOffset: error.span.start,
              endOffset: error.span.end,
            },
          }
        : {}),
      ...(error.code ? { code: error.code } : {}),
      ...(error.diagnosticCode ? { diagnosticCode: error.diagnosticCode } : {}),
    })),
    diagnostics: lspResult.diagnostics.map((diagnostic) => ({
      code: diagnostic.code ?? `${diagnostic.source}/diagnostic`,
      severity: diagnostic.severity,
      message: diagnostic.message,
      ...(diagnostic.details ? {details:diagnostic.details} : {}),
      ...(diagnostic.help ? {help:diagnostic.help} : {}),
      ...(diagnostic.related ? {related:diagnostic.related} : {}),
      ...(diagnostic.fix ? {fix:diagnostic.fix} : {}),
      phase: "typecheck",
      ...(diagnostic.span
        ? {
            span: {
              sourceId,
              startOffset: diagnostic.span.start,
              endOffset: diagnostic.span.end,
            },
          }
        : {}),
    })),
    parse,
  };
}

function projectEditorTypedSpans(
  sourceId: string,
  source: string,
  mechanics: { readonly typedSpans: readonly { readonly span: Span; readonly display: string; readonly exprTag: string }[] } | undefined,
  typedSpans: readonly { readonly id: string; readonly span: { readonly start: number; readonly end: number }; readonly typeString: string; readonly code: string; readonly exprTag: string }[],
  mechanicsSourceId = sourceId,
): EditorTypedSpan[] {
  return [
    ...(mechanics?.typedSpans
      .filter((s) => s.span.sourceId === mechanicsSourceId)
      .map((s, index) => ({
        id: `mechanics:${index}`,
        span: s.span,
        display: s.display,
        type: Engine.typeProjection(s.display),
        code: source.slice(s.span.startOffset, s.span.endOffset),
        exprTag: s.exprTag,
      })) ?? []),
    ...typedSpans.map((typed) => ({
      id: typed.id,
      span: hostSpan(sourceId, typed.span),
      display: typed.typeString,
      type: Engine.typeProjection(typed.typeString),
      code: typed.code,
      exprTag: typed.exprTag,
    })),
  ];
}

function editorParseProjection(sourceId: string, source: string): EditorAnalysisResult["parse"] {
  const result = Reader.parse(source);
  return {
    errors: result.errors.map((error) => ({
      message: error.message,
      ...(error.loc ? { span: spanFromReaderLoc(sourceId, error.loc) } : {}),
    })),
    greenTree: serializeGreenNode(sourceId, result.greenTree, source),
    redTree: serializeRedNode(sourceId, result.redTree),
  };
}

function serializeGreenNode(
  sourceId: string,
  node: ReturnType<typeof Reader.parse>["greenTree"],
  source: string,
  offset = 0,
  depth = 0,
): SyntaxTreeProjection {
  if (depth > 6) {
    return {
      kind: `${node.kind} (max-depth)`,
      span: { sourceId, startOffset: offset, endOffset: offset },
    };
  }

  let cursor = offset;
  return {
    kind: node.kind,
    span: { sourceId, startOffset: offset, endOffset: offset + node.width },
    text: source.slice(offset, offset + node.width),
    children: node.children.map((child) => {
      const childOffset = cursor;
      cursor += child.width;
      if (Reader.isGreenNode(child)) {
        return serializeGreenNode(sourceId, child, source, childOffset, depth + 1);
      }
      return {
        kind: "Token",
        tokenType: child.tokenType,
        span: {
          sourceId,
          startOffset: childOffset,
          endOffset: childOffset + child.width,
        },
        text: `${child.leadingTrivia.map((trivia) => trivia.text).join("")}${child.text}`,
      };
    }),
  };
}

function serializeRedNode(
  sourceId: string,
  node: ReturnType<typeof Reader.parse>["redTree"],
  depth = 0,
): SyntaxTreeProjection {
  if (depth > 6) {
    const fullSpan = node.fullSpan();
    return {
      kind: `${node.kind()} (max-depth)`,
      span: {
        sourceId,
        startOffset: fullSpan.start,
        endOffset: fullSpan.end,
      },
    };
  }

  const fullSpan = node.fullSpan();
  return {
    kind: node.kind(),
    span: {
      sourceId,
      startOffset: fullSpan.start,
      endOffset: fullSpan.end,
    },
    text: node.fullText(),
    children: node.children().map((child) => {
      if (Reader.isRedNode(child)) {
        return serializeRedNode(sourceId, child, depth + 1);
      }
      const span = child.fullSpan();
      return {
        kind: "Token",
        tokenType: child.tokenType(),
        span: {
          sourceId,
          startOffset: span.start,
          endOffset: span.end,
        },
        text: child.fullText(),
      };
    }),
  };
}

function spanFromReaderLoc(sourceId: string, loc: Reader.Loc) {
  return {
    sourceId,
    startOffset: loc.start,
    endOffset: loc.end,
    startLine: loc.line,
    startColumn: loc.col,
  };
}
