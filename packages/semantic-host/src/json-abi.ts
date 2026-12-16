import { JsonAbi as BaseAbi, type JsonResponse } from "@forma-language/host/json-abi";
import { SemanticHost } from "./ts-host.js";
import { utf8ByteLength } from "./abi-projections.js";
import { SEMANTIC_OPERATIONS } from "./host-contract.js";
export * from "./host-contract.js";
export * from "@forma-language/host/json-abi";

/** Default maximum JSON request payload size (2 MiB) enforced before `JSON.parse`. */
export const DEFAULT_MAX_REQUEST_BYTES = 2 * 1024 * 1024;

type Backend = import("@forma-language/prelude-symbolic").VerificationBackend;
export interface JsonAbiOptions {
  /** Trusted host integrations for interactive verification. Never selected by requests. */
  readonly verificationBackends?: readonly Backend[];
  readonly maxRequestBytes?: number | undefined;
}

export class SemanticJsonAbi extends BaseAbi {
  declare readonly host: SemanticHost;
  readonly verificationBackends: readonly Backend[];
  private readonly maxRequestBytes: number;

  constructor(host = new SemanticHost(), options?: JsonAbiOptions) {
    super(host);
    this.verificationBackends = [...(options?.verificationBackends ?? [])];
    const cap = options?.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;
    if (!Number.isSafeInteger(cap) || cap < 1) {
      throw new RangeError(`maxRequestBytes must be a positive safe integer, got ${cap}`);
    }
    this.maxRequestBytes = cap;
  }

  async handleJson(text: string): Promise<JsonResponse> {
    const payloadBytes = utf8ByteLength(text);
    if (payloadBytes > this.maxRequestBytes) {
      return { ok: false, diagnostics: [{
        code: "abi/limit-exceeded", severity: "error",
        message: `Request payload (${payloadBytes} bytes) exceeds maximum (${this.maxRequestBytes} bytes).`,
      }] };
    }
    return super.handleJson(text);
  }

  protected override extension(op: string): ReturnType<BaseAbi["extension"]> {
    return SEMANTIC_OPERATIONS.find(operation => operation.name === op);
  }
}
