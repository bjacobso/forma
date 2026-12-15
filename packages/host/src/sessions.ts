import * as Engine from "@forma-language/core/engine";
import * as Modules from "@forma-language/core/modules";
import type { Effect } from "effect";
import { type KernelError } from "@forma-language/core/diagnostic";
import type { KValue } from "@forma-language/core/evaluator";
import * as LanguageSession from "@forma-language/core/session";
import type { HostTransactionStore } from "./store-transactions.js";
import type { JournalRuntime } from "./journal.js";
import type {
  CallValueRequest,
  CapabilityManifest,
  CheckedRunState,
  CloseSessionRequest,
  CloseSessionResult,
  EvaluationState,
  HostCall,
  HostCallResumeResult,
  HostBuiltinDescriptor,
  ModuleGraphRequest,
  OpenSessionRequest,
  OpenSessionResult,
  ResetSessionRequest,
  ResetSessionResult,
  SessionInfoRequest,
  SessionInfoResult,
  TypePolicy,
} from "./types.js";

export const DEFAULT_STEP_LIMIT = 50_000;

export interface TsSession {
  readonly sessionId: string;
  readonly language: LanguageSession.LanguageSession;
  readonly valueRefs: Map<string, TsRetainedValue>;
  defaultStepLimit: number;
  hostBuiltins: readonly HostBuiltinDescriptor[];
  typePolicy?: TypePolicy | undefined;
  transactions?: HostTransactionStore;
  readonly evaluations: Map<string, TsPendingEvaluation>;
}

interface TsRetainedValue {
  readonly value: KValue;
  readonly apply?: ((args: readonly KValue[]) => Effect.Effect<KValue, KernelError>) | undefined;
  readonly invoke?: ((request: CallValueRequest) => Promise<EvaluationState>) | undefined;
}

export interface TsPendingHostCall {
  readonly call: HostCall;
  readonly resume: (result: HostCallResumeResult) => void;
}

export interface CheckedRunContext {
  readonly grants: ReadonlyMap<string, { readonly name: string; readonly mode: "ask" | "allow"; readonly maxCalls?: number | undefined }>;
  readonly maxHostCalls?: number | undefined;
  readonly type: string;
  readonly manifest: CapabilityManifest;
  hostCalls: number;
  readonly callCounts: Map<string, number>;
}

export interface JournalParentContext {
  readonly runtime: JournalRuntime;
  readonly evaluationPath: readonly number[];
  readonly nextChild: () => number;
}

export interface TsPendingEvaluation {
  readonly session: TsSession;
  readonly evaluationId: string;
  readonly sourceId: string;
  readonly sourceText?: string | undefined;
  readonly checkedRun?: CheckedRunContext | undefined;
  readonly journalRuntime?: JournalRuntime | undefined;
  readonly evaluationPath: readonly number[];
  nextChildIndex: number;
  deadlineMs?: number | undefined;
  timeoutMs?: number | undefined;
  pausedAtMs?: number | undefined;
  completed: boolean;
  aborted: boolean;
  abortReason?: string | undefined;
  pendingCall?: TsPendingHostCall | undefined;
  readonly callQueue: HostCall[];
  readonly callWaiters: ((call: HostCall) => void)[];
  readonly completion: Promise<EvaluationState | CheckedRunState>;
}

/** A session owns all of its mutable state, including its lazy transaction store. */
export class HostSessions {
  #nextSessionId = 1;
  readonly #sessions = new Map<string, TsSession>();

  get(sessionId: string) {
    return this.#sessions.get(sessionId);
  }

  require(sessionId: string): TsSession {
    const session = this.#sessions.get(sessionId);
    if (!session) {
      throw new Error(`Unknown language session: ${sessionId}`);
    }
    return session;
  }

  openSession(request: OpenSessionRequest = {}): OpenSessionResult {
    const sessionId = `ts-session-${this.#nextSessionId++}`;
    this.#sessions.set(sessionId, {
      sessionId,
      language: LanguageSession.openSession({ id: sessionId }),
      valueRefs: new Map(),
      defaultStepLimit: request.defaultStepLimit ?? DEFAULT_STEP_LIMIT,
      hostBuiltins: [],
      evaluations: new Map(),
    });
    return { sessionId };
  }

  /**
   * Create a new isolated session sharing the source session's hydrated prelude
   * state (`env`, `scope`, `preludes`, `parsedPreludes`) with empty user sources.
   */
  forkSession(request: { readonly sessionId: string }): OpenSessionResult {
    const source = this.require(request.sessionId);
    const sessionId = `ts-session-${this.#nextSessionId++}`;
    this.#sessions.set(sessionId, {
      sessionId,
      language: source.language.clonePreludes(sessionId),
      valueRefs: new Map(),
      defaultStepLimit: source.defaultStepLimit,
      hostBuiltins: [...source.hostBuiltins],
      ...(source.typePolicy !== undefined ? { typePolicy: source.typePolicy } : {}),
      evaluations: new Map(),
    });
    return { sessionId };
  }

  sessionInfo(request: SessionInfoRequest): SessionInfoResult {
    const session = this.require(request.sessionId);
    return {
      ...LanguageSession.sessionInfo(session.language),
      diagnostics: [],
    };
  }

  resetSession(request: ResetSessionRequest): ResetSessionResult {
    const session = this.require(request.sessionId);
    session.language.reset();
    session.valueRefs.clear();
    session.evaluations.clear();
    session.hostBuiltins = [];
    session.typePolicy = undefined;
    return {
      sessionId: request.sessionId,
      reset: true,
      diagnostics: [],
    };
  }

  closeSession(request: CloseSessionRequest): CloseSessionResult {
    const session = this.#sessions.get(request.sessionId);
    if (session) {
      session.evaluations.clear();
      session.valueRefs.clear();
      delete session.transactions;
      this.#sessions.delete(request.sessionId);
    }
    return { sessionId: request.sessionId, closed: true };
  }

}

export function resolveSessionSource(
  session: TsSession | undefined,
  request: { readonly sourceId?: string | undefined; readonly source?: string | undefined },
  fallbackSourceId: string,
): { readonly sourceId: string; readonly source: string | undefined } {
  const loaded = session?.language.orderedSources("source") ?? [];
  const single = loaded.length === 1 ? loaded[0] : undefined;
  const sourceId = request.sourceId ?? (!request.source && single ? single.id : fallbackSourceId);
  const source =
    request.source ??
    (request.sourceId !== undefined
      ? session?.language.sourceText(Modules.normalizeModuleId(request.sourceId)) ??
        session?.language.sourceText(request.sourceId)
      : single?.text);
  return { sourceId, source };
}


export function sessionModuleGraph(session: TsSession, request: ModuleGraphRequest): Modules.ModuleGraph {
  const source =
    request.source ?? session.language.sourceText(Modules.normalizeModuleId(request.sourceId));
  if (source === undefined) throw new Error(`Unknown module ${request.sourceId}`);
  return Modules.resolveModuleGraph(
    { id: request.sourceId, source },
    Modules.sourceModuleResolver(
      session.language.orderedSources("source").map((s) => ({ id: s.id, source: s.text })),
    ),
    { ...Engine.moduleCoreOptions(session.language), ...(request.projects ? { projects: request.projects } : {}) },
  );
}
