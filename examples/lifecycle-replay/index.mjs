import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { extractLiterateForma } from "../../packages/forma/dist/index.mjs";
import {
  exploreWorkflowModel, parseWorkflowModelFromSource, replayWorkflowModel,
} from "../../packages/forma/dist/verification.mjs";

export const source = extractLiterateForma(readFileSync(new URL("./README.md", import.meta.url), "utf8"));

export function compile(text) {
  const result = parseWorkflowModelFromSource(text, { sourceId: "README.md" });
  if (!result.model) throw new Error(JSON.stringify(result.diagnostics));
  return result.model;
}

// A normalized log for ONE case. Its sequence numbers are assigned by the host.
// Never silently skip a missing observation or guess between conflicting events.
export function orderedEvents(deliveries) {
  const seen = new Map();
  for (const { sequence, transition } of deliveries) {
    if (!Number.isSafeInteger(sequence) || sequence < 1 || typeof transition !== "string")
      throw new Error("Invalid delivery");
    if (seen.has(sequence) && seen.get(sequence) !== transition)
      throw new Error("Conflicting delivery at " + sequence);
    seen.set(sequence, transition);
  }
  return Array.from({ length: seen.size }, (_, i) => {
    if (!seen.has(i + 1)) throw new Error("Missing delivery " + (i + 1));
    return { transition: seen.get(i + 1) };
  });
}

export const deliveries = [
  { sequence: 1, transition: "day-passed" },
  { sequence: 2, transition: "screening-completed" },
  { sequence: 2, transition: "screening-completed" },
  { sequence: 4, transition: "ticket-opened" },
  { sequence: 3, transition: "screening-cleared" },
  { sequence: 5, transition: "ticket-resolved" },
  { sequence: 6, transition: "day-passed" },
  { sequence: 7, transition: "day-passed" },
  { sequence: 8, transition: "activate" },
];

// One-shot keys suit this case because a resolved ticket cannot reopen.
// This local set simulates a host accepting a proposal at each observed prefix.
export function simulate(model, log, accepted = new Set()) {
  const events = orderedEvents(log);
  return replayWorkflowModel(model, events).map((snapshot, i) => {
    const offered = [];
    if (!snapshot.violatedLaw) {
      for (const proposal of Object.values(snapshot.proposals)) {
        const id = JSON.stringify([proposal.kind, proposal.key]);
        if (accepted.has(id)) continue;
        accepted.add(id);
        offered.push(proposal);
      }
    }
    return { event: events[i - 1]?.transition ?? "initial", ...snapshot, offered };
  });
}

export function compare() {
  const model = compile(source);
  const proposed = compile(source.replace("(derive at-risk (and (< state.days 3)", "(derive at-risk (and (< state.days 2)"));
  const before = exploreWorkflowModel(model);
  const after = exploreWorkflowModel(proposed);
  const trace = after.counterexample;
  if (!trace) return { before, after };
  const replay = m => replayWorkflowModel(m, trace.steps).at(-1);
  return { before, after, witness: { events: trace.steps.map(s => s.transition),
    before: replay(model), after: replay(proposed) } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const model = compile(source);
  const accepted = new Set();
  const history = simulate(model, deliveries, accepted);
  console.table(history.map(({ event, state, facts, offered }) => ({
    event, days: state.days, screening: state.screening, ticket: state.ticket,
    gap: facts["review-gap"], stage: state.stage, offer: offered[0]?.kind ?? "",
  })));
  const repeat = simulate(model, deliveries, accepted);
  console.log("New offers on replay", repeat.flatMap(step => step.offered).length);
  const { before, after, witness } = compare();
  console.log("Original", before.verdict, before.stats.stateCount, "states,", before.stats.edgeCount, "edges");
  console.log("Proposed one-day threshold", after.verdict, after.counterexample?.violatedLaw);
  if (witness) console.log(JSON.stringify(witness, null, 2));
  if (before.verdict !== "holds-in-model" || !witness?.after.violatedLaw) process.exitCode = 1;
}
