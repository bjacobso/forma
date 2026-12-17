import { composeLowerings } from "@forma-language/surface-syntax";
import { standardLowerings } from "@forma-language/surface-syntax/standard";
import { surfaceError } from "./errors.js";
import { patternBindings } from "./members.js";
import { stripTypeMetadata } from "./domain.js";

// One composition point for descriptor collection, checking and emission.
// Defer access to the surface helpers until lowering to avoid module initialization cycles.
export const domainLowering = composeLowerings({
  surfaceError: (message, at) => surfaceError(message, at),
  patternBindings: pattern => patternBindings(pattern),
  stripTypeMetadata: (type, keep) => stripTypeMetadata(type, keep),
}, ...standardLowerings);
