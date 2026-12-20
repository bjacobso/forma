import { expect, test } from "vitest";
import {
  exploreWorkflowModel, parseWorkflowModelFromSource, replayWorkflowModel,
  type WorkflowModelSpec,
} from "../src/index.js";

function parse(body: string): WorkflowModelSpec {
  const result = parseWorkflowModelFromSource(`(workflow-model Queue ${body})`);
  if (!result.model) throw new Error(JSON.stringify(result.diagnostics));
  return result.model;
}

const queue = `
  (domain Size [0 1 2])
  (initial {:size 0})
  (derive full (>= state.size 2))
  (reaction notify :when full :propose {:kind "alert" :key "queue" :size state.size})
  (transition put :params {:size Size} :update (assoc state :size size))
  (transition drain :guard (some? notify) :update (assoc state :size 0))
  (law covered :when (= state.size 2) :holds (some? notify))`;

test("observations are recomputed and never added to stored state", () => {
  const model = parse(queue);
  const events = [{transition:"put", params:{size:2}}, {transition:"drain"}];
  const trace = replayWorkflowModel(model, events);
  expect(trace).toStrictEqual([
    {state:{size:0}, facts:{full:false}, proposals:{}},
    {state:{size:2}, facts:{full:true}, proposals:{notify:{kind:"alert", key:"queue", size:2}}},
    {state:{size:0}, facts:{full:false}, proposals:{}},
  ]);
  expect(replayWorkflowModel(model, events)).toStrictEqual(trace);
  const report = exploreWorkflowModel(model);
  expect(report.verdict).toBe("holds-in-model");
  expect(report.stats.stateCount).toBe(3);
  expect(report.stats.transitionFireCounts.drain).toBe(1);
});

test("counterexample parameters replay using the same guards and binding order", () => {
  const before = exploreWorkflowModel(parse(queue));
  const broken = parse(queue.replace("(>= state.size", "(> state.size"));
  const changed = exploreWorkflowModel(broken);
  expect(changed.modelHash).not.toBe(before.modelHash);
  expect(exploreWorkflowModel(parse(queue.replace('"alert"', '"warn"'))).modelHash).not.toBe(before.modelHash);
  expect(changed.verdict).toBe("counterexample");
  const trace = changed.counterexample!;
  const result = replayWorkflowModel(broken, trace.steps);
  expect(result.at(-1)).toMatchObject({state:trace.violatingState, violatedLaw:"covered"});
  expect(trace.steps[0]?.params).toEqual({size:2});
});

test("invalid events and ambiguous initial states are rejected", () => {
  const model = parse(queue);
  for (const event of [
    {transition:"missing"}, {transition:"drain"}, {transition:"put"},
    {transition:"put", params:{size:3}}, {transition:"put", params:{other:1}},
    {transition:"put", params:{size:1, other:1}},
  ]) expect(() => replayWorkflowModel(model, [event])).toThrow(/Event 0/);
  const choices = parse(queue + " (initial {:size 1})");
  expect(() => replayWorkflowModel(choices, [])).toThrow(/initial/);
  expect(() => replayWorkflowModel(choices, [], 2)).toThrow(/initial/);
  expect(replayWorkflowModel(choices, [], 1)[0]?.state).toEqual({size:1});
});

test.each([
  '(derive state false)',
  '(derive full true) (derive full false)',
  '(derive later unknown)',
  '(derive x 1) (domain Values [0]) (transition set :params {:x Values} :update state)',
  '(reaction plan :when true :propose {:kind "alert"})',
  '(reaction plan :when "yes" :propose {:kind "alert" :key "test"})',
  '(reaction plan :when false :propose (http/get "invalid"))',
])("invalid workflow bindings cannot pass verification or replay %s", body => {
  const model = parse(`(initial {}) ${body} (law trivial :holds true)`);
  const report = exploreWorkflowModel(model);
  expect(report.verdict).toBe("inconclusive");
  expect(report.unsupportedOperations[0]?.span).toBeDefined();
  expect(() => replayWorkflowModel(model, [])).toThrow();
});
