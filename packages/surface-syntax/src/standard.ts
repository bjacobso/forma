import { head, name, type DomainLowering } from "./index.js";
import { lowerActionProgram } from "./action.js";
import { lowerOntologyOperations } from "./ontology-effect.js";

const ontologyLowering: DomainLowering = {
  declarations(forms, authorForms, context) {
    const knownActions = new Set<string>();
    for (const form of authorForms) {
      if (form._tag !== "List" || head(form) !== ":") continue;
      const binding = name(form.items[1]);
      const signature = form.items[2];
      const result = signature?._tag === "List" && head(signature) === "->"
        ? signature.items.at(-1) : signature;
      if (binding && head(result) === "Action") knownActions.add(binding);
    }
    return lowerActionProgram(forms, context, knownActions);
  },
  effects: lowerOntologyOperations,
};

export const standardLowerings: readonly DomainLowering[] = [ontologyLowering];
