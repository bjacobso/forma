/**
 * Read-only MCP tool definitions, handler, and standalone protocol server for
 * RFC 0032 dual-interpretation lab inspection. Zero capabilities, zero writes.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv-provider.js";
import type { JsonSchemaType } from "@modelcontextprotocol/sdk/validation/types.js";
import {
  SUPPORTED_REVISIONS,
  createLabEngine,
  type LabCallOptions,
  type LabEngine,
  type LabEngineOptions,
} from "./lab-commands.js";

const nonEmptyString = { type: "string", minLength: 1 };
const revisionEnum = { type: "string", enum: [...SUPPORTED_REVISIONS] };

function inputSchema(
  properties: Record<string, object>,
  required: string[] = [],
): Tool["inputSchema"] {
  return {
    type: "object",
    properties,
    required,
    additionalProperties: false,
  };
}

export const LAB_MCP_TOOLS: readonly Tool[] = [
  {
    name: "lab_open_report",
    description:
      "Open and validate an RFC 0032 dual-interpretation report inside the confined workspace root. Read-only, bounded session.",
    inputSchema: inputSchema(
      {
        path: nonEmptyString,
        expectedSources: {
          type: "object",
          properties: {
            transitionHash: nonEmptyString,
            lawsHash: nonEmptyString,
            operationHash: nonEmptyString,
          },
          additionalProperties: false,
        },
        requireLiveEvidence: { type: "boolean" },
      },
      ["path"],
    ),
  },
  {
    name: "lab_select_revision",
    description:
      "Inspect a read-only revision (base, M1, M2, M3, repaired) for an open lab session and report its changed case count and first changed key.",
    inputSchema: inputSchema(
      {
        handle: nonEmptyString,
        revisionId: nonEmptyString,
      },
      ["handle", "revisionId"],
    ),
  },
  {
    name: "lab_inspect_law",
    description:
      "Inspect recorded per-law evidence entries (preserving exact grades, axioms, models, and inconclusive reasons) for a lawId or law group.",
    inputSchema: inputSchema(
      {
        handle: nonEmptyString,
        lawId: nonEmptyString,
        revisionId: nonEmptyString,
      },
      ["handle", "lawId"],
    ),
  },
  {
    name: "lab_replay_case",
    description:
      "Evaluate a single transfer input (debitBefore, creditBefore, amount, sameAccount) on a revision with zero host capabilities.",
    inputSchema: inputSchema(
      {
        handle: nonEmptyString,
        revisionId: revisionEnum,
        input: {
          type: "object",
          properties: {
            debitBefore: { type: "number" },
            creditBefore: { type: "number" },
            amount: { type: "number" },
            sameAccount: { type: "boolean" },
          },
          required: ["debitBefore", "creditBefore", "amount", "sameAccount"],
          additionalProperties: false,
        },
      },
      ["handle", "revisionId", "input"],
    ),
  },
  {
    name: "lab_compare_revisions",
    description:
      "Compare two revisions over the 350-case grid using the pure Forma evaluator with zero host capabilities.",
    inputSchema: inputSchema(
      {
        handle: nonEmptyString,
        baseRevisionId: nonEmptyString,
        targetRevisionId: nonEmptyString,
      },
      ["handle", "baseRevisionId", "targetRevisionId"],
    ),
  },
  {
    name: "lab_close_session",
    description: "Close and clean up an open lab inspection session handle.",
    inputSchema: inputSchema(
      {
        handle: nonEmptyString,
      },
      ["handle"],
    ),
  },
];

const LAB_TOOL_NAMES = new Set(LAB_MCP_TOOLS.map((tool) => tool.name));

export function isLabMcpTool(name: string): boolean {
  return LAB_TOOL_NAMES.has(name);
}

export interface LabMcpHandler {
  readonly tools: readonly Tool[];
  readonly lab: LabEngine;
  isLabTool(name: string): boolean;
  handle(name: string, args: unknown, opts?: LabCallOptions): Promise<Record<string, unknown>>;
  dispose(): void;
}

export function createLabMcpHandler(options: LabEngineOptions = {}): LabMcpHandler {
  const lab = createLabEngine(options);
  const validator = new AjvJsonSchemaValidator();
  const validators = new Map(
    LAB_MCP_TOOLS.map((tool) => [
      tool.name,
      validator.getValidator<Record<string, unknown>>(tool.inputSchema as JsonSchemaType),
    ]),
  );

  return {
    tools: LAB_MCP_TOOLS,
    lab,
    isLabTool: isLabMcpTool,

    async handle(name: string, rawArgs: unknown, opts?: LabCallOptions): Promise<Record<string, unknown>> {
      const validate = validators.get(name);
      if (!validate) {
        return { ok: false, errorCode: "UNKNOWN_TOOL", message: `Unknown lab tool "${name}".` };
      }
      const validated = validate(rawArgs ?? {});
      if (!validated.valid) {
        return {
          ok: false,
          errorCode: "INVALID_REQUEST",
          message: validated.errorMessage ?? `Invalid arguments for "${name}".`,
        };
      }
      const args = validated.data;
      switch (name) {
        case "lab_open_report":
          return (await lab.openReport(
            {
              path: String(args.path),
              ...(args.expectedSources !== undefined
                ? { expectedSources: args.expectedSources as Record<string, string> }
                : {}),
              ...(args.requireLiveEvidence !== undefined
                ? { requireLiveEvidence: Boolean(args.requireLiveEvidence) }
                : {}),
            },
            opts,
          )) as unknown as Record<string, unknown>;
        case "lab_select_revision":
          return (await lab.selectRevision(
            { handle: String(args.handle), revisionId: String(args.revisionId) },
            opts,
          )) as unknown as Record<string, unknown>;
        case "lab_inspect_law":
          return (await lab.inspectLaw(
            {
              handle: String(args.handle),
              lawId: String(args.lawId),
              ...(args.revisionId !== undefined ? { revisionId: String(args.revisionId) } : {}),
            },
            opts,
          )) as unknown as Record<string, unknown>;
        case "lab_replay_case":
          return (await lab.replayCase(
            {
              handle: String(args.handle),
              revisionId: String(args.revisionId),
              input: args.input,
            },
            opts,
          )) as unknown as Record<string, unknown>;
        case "lab_compare_revisions":
          return (await lab.compareRevisions(
            {
              handle: String(args.handle),
              baseRevisionId: String(args.baseRevisionId),
              targetRevisionId: String(args.targetRevisionId),
            },
            opts,
          )) as unknown as Record<string, unknown>;
        case "lab_close_session":
          return (await lab.closeSession({ handle: String(args.handle) }, opts)) as unknown as Record<string, unknown>;
        default:
          return { ok: false, errorCode: "UNKNOWN_TOOL", message: `Unknown lab tool "${name}".` };
      }
    },

    dispose() {
      lab.dispose();
    },
  };
}

export interface LabMcpServerHandle {
  readonly server: Server;
  readonly handler: LabMcpHandler;
  dispose(): void;
}

export function createLabMcpServer(options: LabEngineOptions = {}): LabMcpServerHandle {
  const handler = createLabMcpHandler(options);
  const server = new Server(
    { name: "forma-lab", version: "0.3.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...handler.tools],
  }));

  server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    const result = await handler.handle(params.name, params.arguments ?? {}, {
      signal: extra?.signal,
    });
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(result),
        },
      ],
      structuredContent: result,
      ...(result.ok === false ? { isError: true } : {}),
    };
  });

  return {
    server,
    handler,
    dispose() {
      handler.dispose();
    },
  };
}
