/** JSON boundary for process embeddings. One host instance owns daemon sessions. */
import { Schema } from "effect";
import * as Engine from "@forma-language/core/engine";
import { TsLanguageHost } from "./ts-host.js";
import { utf8ByteLength } from "./abi-projections.js";
import {
  ALL_HOST_CAPABILITIES,
  ALL_HOST_OPERATIONS,
  AllJsonRequest,
  HOST_ABI_VERSION,
  JsonResponse,
  semverVersion,
} from "./host-contract.js";
export {
  ALL_HOST_CAPABILITIES,
  ALL_HOST_OPERATIONS,
  AllJsonRequest,
  HOST_ABI_VERSION,
  HOST_CAPABILITIES,
  HOST_OPERATIONS,
  JsonDiagnostic,
  JsonRequest,
  JsonResponse,
  JsonSemanticCompareReport,
  JsonSemanticDistinguishReport,
  JsonSemanticLimits,
  JsonSemanticReviewProposal,
  JsonSemanticReviewValidationResult,
  JsonSemanticRevisionHandle,
  JsonSemanticTypedValue,
  JsonSemanticValueDomain,
  JsonValueProjection,
  SEMANTIC_CAPABILITIES,
  SEMANTIC_CAPABILITY,
  SEMANTIC_OPERATIONS,
  SemanticJsonRequest,
  TypeScheme,
  hostAbiSchema,
  semanticAbiSchema,
  semanticCapabilitiesFor,
} from "./host-contract.js";

/** Default maximum JSON request payload size (2 MiB) enforced before `JSON.parse`. */
export const DEFAULT_MAX_REQUEST_BYTES = 2 * 1024 * 1024;

export interface JsonAbiOptions {
  readonly maxRequestBytes?: number | undefined;
}

const errorResponse = (code: string, message: string): JsonResponse => ({ ok: false, diagnostics: [{ code, severity: "error", message }] });

export class JsonAbi {
  private readonly sessions = new Set<string>();
  private readonly maxRequestBytes: number;
  constructor(readonly host = new TsLanguageHost(), options?: JsonAbiOptions) {
    const cap = options?.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;
    if (!Number.isSafeInteger(cap) || cap < 1) {
      throw new RangeError(`maxRequestBytes must be a positive safe integer, got ${cap}`);
    }
    this.maxRequestBytes = cap;
  }

  async handleJson(text: string): Promise<JsonResponse> {
    const payloadBytes = utf8ByteLength(text);
    if (payloadBytes > this.maxRequestBytes) {
      return errorResponse(
        "abi/limit-exceeded",
        `Request payload (${payloadBytes} bytes) exceeds maximum (${this.maxRequestBytes} bytes).`,
      );
    }
    let input: unknown;
    try { input = JSON.parse(text); } catch (error) { return errorResponse("abi/invalid-json", String(error)); }
    const op = input && typeof input === "object" && "op" in input ? input.op : undefined;
    if (typeof op !== "string") return errorResponse("abi/missing-op", "Request JSON must include a string op field.");
    const abiVersion = input && typeof input === "object" && "abiVersion" in input ? input.abiVersion : undefined;
    if (typeof abiVersion === "string" && Schema.is(semverVersion)(abiVersion) && abiVersion.split(".")[0] !== HOST_ABI_VERSION.split(".")[0]) {
      return errorResponse("abi/version-mismatch", `Request ABI ${abiVersion} is incompatible with host ABI ${HOST_ABI_VERSION}. Use the same major version.`);
    }
    if (input && typeof input === "object") {
      const config = input as {hostBuiltins?:unknown; typePolicy?:unknown; source?:unknown; sourceId?:unknown};
      try { Engine.validateHostTypes(config, typeof config.source === "string" ? config.source : ""); }
      catch (error) { return {ok:false, diagnostics:[Engine.diagnosticFromUnknown(error,"typecheck",typeof config.sourceId === "string" ? config.sourceId : "request")]}; }
    }
    let request: AllJsonRequest;
    try { request = Schema.decodeUnknownSync(AllJsonRequest)(input, { onExcessProperty: "error" }); }
    catch (error) {
      return errorResponse(ALL_HOST_CAPABILITIES.some(name => name === op) ? "abi/invalid-request" : "abi/unsupported-op", String(error));
    }
    const operation = ALL_HOST_OPERATIONS.find(operation => operation.name === request.op)!;
    if (operation.sessionScope !== "none" && "sessionId" in request && request.sessionId) {
      if (!this.sessions.has(request.sessionId)) return errorResponse("abi/unknown-session", `Unknown session ${request.sessionId}. Open a session first.`);
    }
    try {
      const result = await operation.project({ host: this.host, sessions: this.sessions }, request);
      Schema.decodeUnknownSync(operation.response)(result);
      return Schema.decodeUnknownSync(JsonResponse)(result);
    }
    catch (error) { return errorResponse("internal/error", `Internal error while handling ${op}: ${String(error)}`); }
  }
}
