import { sha256 } from "@forma-language/core/artifact";
import { canonicalJson } from "@forma-language/core/prelude-sdk";
import type { SemanticRevisionHandle } from "@forma-language/semantic";
import type { SemanticReplState } from "./semantic/repl-commands.js";
import type { SemanticHost } from "./ts-host.js";

// Strip omitted optional fields exactly as a JSON transport would before sorting keys.
export function contentDigest(data: unknown) {
  const encoded = JSON.stringify(data);
  if (encoded.length > 131072) throw new Error("Portable evidence exceeds 131072 characters");
  return sha256(canonicalJson(JSON.parse(encoded)));
}

export function checkpoint(host: SemanticHost, sessionId: string, state: SemanticReplState) {
  const entries = state.listAliases().map(({ alias, revision }) => {
    const { sourceId, source } = host.standaloneRevision(sessionId, revision);
    return {
      alias,
      sourceId,
      source,
      graphDigest: revision.graphDigest,
      profileDigest: revision.profileDigest,
    };
  });
  if (!entries.length || entries.length > 16)
    throw new Error("Checkpoint requires 1–16 standalone revisions");
  const data = { version: "forma-revisions/v1", entries };
  return { ...data, digest: contentDigest(data) };
}

export async function restoreCheckpoint(
  host: SemanticHost,
  sessionId: string,
  state: SemanticReplState,
  saved: ReturnType<typeof checkpoint>,
) {
  if (state.listAliases().length) throw new Error("Restore requires an empty revision registry");
  const { digest, ...data } = saved;
  if (
    data.version !== "forma-revisions/v1" ||
    !Array.isArray(data.entries) ||
    !data.entries.length ||
    data.entries.length > 16 ||
    contentDigest(data) !== digest
  )
    throw new Error("Invalid revision checkpoint");
  const pending = new Map<string, SemanticRevisionHandle>();
  try {
    for (const { alias, sourceId, source, graphDigest, profileDigest } of data.entries) {
      if (
        typeof alias !== "string" ||
        typeof sourceId !== "string" ||
        typeof source !== "string" ||
        pending.has(alias) ||
        !state.validateNewAlias(alias).ok
      )
        throw new Error("Invalid checkpoint entry");
      const pin = await host.semanticPin({
        sessionId,
        entryModuleId: sourceId,
        modules: [{ sourceId, source }],
      });
      if (!pin.ok) throw new Error(pin.message);
      pending.set(alias, pin.revision);
      if (pin.revision.graphDigest !== graphDigest || pin.revision.profileDigest !== profileDigest)
        throw new Error("Checkpoint source or profile changed");
      host.standaloneRevision(sessionId, pin.revision);
    }
    if (state.listAliases().length) throw new Error("Revision registry changed during restore");
    for (const handle of pending.values()) host.standaloneRevision(sessionId, handle);
    for (const [alias, handle] of pending) state.register(handle, alias);
    return { aliases: [...pending.keys()], digest };
  } catch (error) {
    for (const revision of pending.values()) await host.semanticDiscard({ sessionId, revision });
    throw error;
  }
}
