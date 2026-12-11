import { parse } from "@forma-language/core/engine";
import {
  checkMachineInvariants,
  compileMetaKitProgram,
  evaluateTransitionCan,
  type MetaKitDomainMap,
  type MetaKitProgramIR,
} from "@forma-language/prelude-metakit";
import type {
  Diagnostic,
  MetaKitMachineCheckSummary,
  MetaKitPartialEvalCase,
  MetaKitRunSummary,
  RunRequest,
  RunResult,
} from "./protocol";

const DEFAULT_DOMAINS: MetaKitDomainMap = {
  balance: [0, 5, 10, 20],
  reserved: [0, 5, 10, 20],
  amount: [-5, 0, 5, 10, 15, 20],
};

/**
 * Compiles a MetaKit Forma program into `@doeixd/metakit` Effect 4 TypeScript,
 * runs live 3-valued partial evaluation on transition guards, and runs bounded
 * invariant checking across every declared machine.
 */
export function compileMetaKitDemo(request: RunRequest): RunResult {
  const started = performance.now();
  const parsed = parse({ sourceId: request.sourceId, source: request.source });
  const readMs = Math.max(0, performance.now() - started);

  const compiled = compileMetaKitProgram(request.source, { sourceId: request.sourceId });
  const diagnostics: Diagnostic[] = compiled.diagnostics.map((diagnostic) => ({
    ...diagnostic,
    phase: diagnostic.phase === "parse" ? "parse" : "typecheck",
  }));

  const readErrors = diagnostics.filter((d) => d.phase === "parse" && d.severity === "error");
  let metakit: MetaKitRunSummary | undefined;
  let display = "MetaKit declarations checked";

  if (compiled.ok && compiled.program) {
    metakit = analyzeMetaKitProgram(compiled.program);
    display = formatMetaKitDisplay(compiled.program, metakit);
  }

  const checkMs = Math.max(0, performance.now() - started - readMs);

  return {
    id: request.id,
    sourceId: request.sourceId,
    diagnostics,
    passResults: [
      { ...parsed, diagnostics: readErrors, durationMs: readMs },
      ...(readErrors.length
        ? []
        : [
            {
              pass: "typecheck" as const,
              sourceId: request.sourceId,
              diagnostics,
              display,
              durationMs: checkMs,
            },
          ]),
    ],
    ...(compiled.ok ? {} : { stoppedAt: readErrors.length ? ("parse" as const) : ("typecheck" as const) }),
    ...(compiled.code ? { generatedCode: compiled.code } : {}),
    declarations: compiled.declarations,
    ...(metakit ? { metakit } : {}),
  };
}

function analyzeMetaKitProgram(program: MetaKitProgramIR): MetaKitRunSummary {
  const partialEval = evaluateDemoScenarios(program);
  const machines: MetaKitMachineCheckSummary[] = program.machines.map((machine) => {
    const report = checkMachineInvariants(program, DEFAULT_DOMAINS, {
      machineName: machine.name,
    });
    return {
      machine: report.machine,
      entity: report.entity,
      verdict: report.verdict,
      validStatesChecked: report.validStatesChecked,
      totalTransitionsChecked: report.totalTransitionsChecked,
      totalFiredTransitions: report.totalFiredTransitions,
      perTransition: report.perTransition.map((entry) => ({
        transition: entry.transition,
        status: entry.status,
        firedPairs: entry.firedPairs,
      })),
      ...(report.counterexample
        ? {
            counterexample: {
              transition: report.counterexample.transition,
              before: { ...report.counterexample.before },
              input: { ...report.counterexample.input },
              after: { ...report.counterexample.after },
              violated: report.counterexample.violated,
            },
          }
        : {}),
      ...(report.reason ? { reason: report.reason } : {}),
    };
  });
  return { partialEval, machines };
}

function evaluateDemoScenarios(program: MetaKitProgramIR): MetaKitPartialEvalCase[] {
  const withdraw = program.transitions.find((t) => t.name === "Withdraw");
  if (withdraw) {
    const entity = program.entities.find((e) => e.name === withdraw.stateEntity);
    const hasAccountFields =
      entity &&
      ["status", "balance", "reserved"].every((field) =>
        entity.fields.some((f) => f.name === field),
      );
    const hasAmountInput = withdraw.inputFields.some((f) => f.name === "amount");

    if (hasAccountFields && hasAmountInput) {
      const frozen = evaluateTransitionCan(program, "Withdraw", {
        state: { status: "frozen", balance: 100, reserved: 20 },
      });
      const openUnknown = evaluateTransitionCan(program, "Withdraw", {
        state: { status: "open", balance: 100, reserved: 20 },
      });
      const openValid = evaluateTransitionCan(program, "Withdraw", {
        state: { status: "open", balance: 100, reserved: 20 },
        input: { amount: 50 },
      });
      return [
        {
          label: "Frozen account, amount unknown",
          transition: "Withdraw",
          stateSummary: '{status: "frozen", balance: 100, reserved: 20}',
          inputSummary: "amount: ?",
          verdict: frozen.verdict,
          residualSource: frozen.residualSource,
          missingBindings: [...frozen.missingBindings],
        },
        {
          label: "Open account, amount unknown",
          transition: "Withdraw",
          stateSummary: '{status: "open", balance: 100, reserved: 20}',
          inputSummary: "amount: ?",
          verdict: openUnknown.verdict,
          residualSource: openUnknown.residualSource,
          missingBindings: [...openUnknown.missingBindings],
        },
        {
          label: "Open account, amount = 50",
          transition: "Withdraw",
          stateSummary: '{status: "open", balance: 100, reserved: 20}',
          inputSummary: "{amount: 50}",
          verdict: openValid.verdict,
          residualSource: openValid.residualSource,
          missingBindings: [...openValid.missingBindings],
        },
      ];
    }
  }

  // Fallback for user-edited custom transition names: partially evaluate the first transition with unknown inputs.
  const first = program.transitions[0];
  if (!first) return [];
  const can = evaluateTransitionCan(program, first.name, {});
  return [
    {
      label: `${first.name} (partial state & input)`,
      transition: first.name,
      stateSummary: "?",
      inputSummary: "?",
      verdict: can.verdict,
      residualSource: can.residualSource,
      missingBindings: [...can.missingBindings],
    },
  ];
}

function formatMetaKitDisplay(program: MetaKitProgramIR, summary: MetaKitRunSummary): string {
  const counts = [
    `${program.entities.length} ${program.entities.length === 1 ? "entity" : "entities"}`,
    `${program.invariants.length} ${program.invariants.length === 1 ? "invariant" : "invariants"}`,
    `${program.transitions.length} ${program.transitions.length === 1 ? "transition" : "transitions"}`,
    `${program.machines.length} ${program.machines.length === 1 ? "machine" : "machines"}`,
  ].join(" · ");

  const machineLines = summary.machines.map((m) =>
    m.verdict === "holds-in-model"
      ? `${m.machine}: HOLDS (${m.validStatesChecked} valid states, ${m.totalFiredTransitions} fired transitions)`
      : m.verdict === "counterexample" && m.counterexample
        ? `${m.machine}: REFUTED in ${m.counterexample.transition} — violates ${m.counterexample.violated}`
        : `${m.machine}: INCONCLUSIVE${m.reason ? ` (${m.reason})` : ""}`,
  );

  return [counts, ...machineLines].join("\n");
}
