import { PostMan } from "./PostMan.ts";
import {
  type ActorId,
  createActorId,
  System,
  type TopicName,
} from "./types.ts";
import { LogChannel } from "@mommysgoodpuppy/logchannel";
import { randomUUID } from "./utils.ts";
import {
  closeAllTransports,
  handleTransportCancel,
  handleTransportOffer,
  handleTransportSignal,
  listTransports,
  setLocalProcessId,
  type TransportOffer,
} from "./Transport.ts";

//default actor functions

function internalPostMan() {
  return PostMan as unknown as {
    state: {
      id: ActorId;
      name: string;
      addressBook: Set<ActorId>;
    };
    functions: {
      __INIT__?: (payload: unknown, actorId: ActorId) => void;
      __SHUTDOWN__?: (
        payload: unknown,
        actorId: ActorId,
      ) => unknown | Promise<unknown>;
      __HEALTH__?: (
        payload: unknown,
        actorId: ActorId,
      ) => unknown | Promise<unknown>;
      __SNAPSHOT__?: (
        payload: unknown,
        actorId: ActorId,
      ) => unknown | Promise<unknown>;
      __RESTORE__?: (
        payload: unknown,
        actorId: ActorId,
      ) => unknown | Promise<unknown>;
      __HOTPATCHED__?: (
        payload: { functions: string[] },
        actorId: ActorId,
      ) => unknown | Promise<unknown>;
    };
    worker: Worker;
    PostMessage: (...args: unknown[]) => unknown;
  };
}

const AsyncFunction = Object.getPrototypeOf(async function () {})
  .constructor as new (
    ...args: string[]
  ) => (...values: unknown[]) => Promise<unknown>;

/**
 * Evaluate `code` inside an actor with its own `state` in scope.
 *
 * Actors may override `EVALJS` to widen the scope with their own locals; actor
 * functions win over these defaults. Errors are returned rather than thrown so
 * that a bad expression from the agent REPL cannot take the worker down.
 */
function inspectEvalResult(result: unknown): string {
  if (typeof Deno !== "undefined" && typeof Deno.inspect === "function") {
    return Deno.inspect(result, {
      depth: 8,
      iterableLimit: 200,
      strAbbreviateSize: 20_000,
      getters: false,
      colors: false,
    });
  }
  if (typeof result === "string") return JSON.stringify(result);
  if (
    result === null || result === undefined || typeof result === "number" ||
    typeof result === "boolean" || typeof result === "bigint"
  ) {
    return String(result);
  }
  try {
    const seen = new WeakSet<object>();
    const json = JSON.stringify(
      result,
      (_key, value) => {
        if (typeof value === "bigint") return `${value}n`;
        if (typeof value === "object" && value !== null) {
          if (seen.has(value)) return "[Circular]";
          seen.add(value);
          if (value instanceof Map) return Object.fromEntries(value.entries());
          if (value instanceof Set) return [...value];
        }
        return value;
      },
      2,
    );
    if (json !== undefined) {
      return json.length > 20_000 ? `${json.slice(0, 20_000)}…` : json;
    }
  } catch {
    // fall through
  }
  return String(result);
}

async function evaluateActorJs(code: string, state: unknown) {
  const names = ["state", "PostMan", "globalThis"];
  const values = [state, PostMan, globalThis];
  try {
    let evaluator: (...values: unknown[]) => Promise<unknown>;
    try {
      // Prefer expression form so `state.foo` returns a value without `return`.
      evaluator = new AsyncFunction(
        ...names,
        `"use strict"; return (${code}\n);`,
      );
    } catch {
      evaluator = new AsyncFunction(...names, `"use strict"; ${code}`);
    }
    const result = await evaluator(...values);
    return {
      ok: true,
      type: result === null ? "null" : typeof result,
      inspected: inspectEvalResult(result),
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error
        ? (error.stack ?? error.message)
        : String(error),
    };
  }
}

async function runShutdownHook(
  payload: unknown,
  closeWorker: boolean,
): Promise<true> {
  const InternalPostMan = internalPostMan();
  LogChannel.log("postman", "Running actor shutdown hook...");
  await InternalPostMan.functions.__SHUTDOWN__?.(
    payload,
    InternalPostMan.state.id,
  );
  closeAllTransports();
  if (closeWorker) {
    // runFunctions posts the callback response after this function resolves.
    // Closing on the next task lets that acknowledgement reach the parent first.
    setTimeout(() => {
      LogChannel.log("postman", "Actor shutdown complete; closing worker");
      globalThis.close();
    }, 0);
  }
  return true;
}

export const functions = {
  //initialize actor
  INIT: (
    payload: {
      callbackKey: string;
      originalPayload: string | null;
      actorId?: ActorId;
      processId?: string;
    } | null,
  ) => {
    if (
      typeof Deno === "undefined" && typeof payload?.processId === "string" &&
      payload.processId
    ) {
      setLocalProcessId(payload.processId);
    }
    const InternalPostMan = internalPostMan();
    const rawId = payload?.actorId ??
      `${InternalPostMan.state?.name}@${randomUUID()}`;
    InternalPostMan.state.id = createActorId(rawId);
    const callbackKey = payload?.callbackKey || "";
    InternalPostMan.PostMessage({
      address: { fm: InternalPostMan.state.id, to: System },
      type: "LOADED",
      payload: {
        actorId: InternalPostMan.state.id,
        callbackKey,
      },
    });
    InternalPostMan.functions.__INIT__?.(
      payload?.originalPayload || null,
      InternalPostMan.state.id,
    );
    LogChannel.log(
      "postmanCreate",
      `initialized ${InternalPostMan.state.id} actor with args:`,
      payload?.originalPayload || null,
    );
  },
  EVALJS: async (payload: { code?: string } | null) => {
    const InternalPostMan = internalPostMan();
    const code = payload?.code;
    if (typeof code !== "string" || code.trim().length === 0) {
      return { ok: false, error: "EVALJS requires a non-empty `code` string" };
    }
    return await evaluateActorJs(code, InternalPostMan.state);
  },
  // Internal lifecycle messages. Callers shut actors down with
  // `postal.shutdown(id)` / `PostMan.shutdown(id)`; these are the wire protocol
  // underneath (and the only path to a peer reachable just by message).
  // Native actors (stageforge-actor, petplay_ovrdriver) match these names too.
  /** Runs `__SHUTDOWN__` and closes transports; the worker stays up. */
  SHUTDOWN: (payload: unknown) => runShutdownHook(payload, false),
  /** As SHUTDOWN, then closes the worker once the acknowledgement is sent. */
  SHUTDOWN_AND_CLOSE: (payload: unknown) => runShutdownHook(payload, true),
  HEALTH: async (payload: unknown) => {
    const InternalPostMan = internalPostMan();
    const base = {
      ok: true,
      actorId: InternalPostMan.state.id,
      name: InternalPostMan.state.name,
      addressBookSize: InternalPostMan.state.addressBook.size,
    };
    try {
      const details = await InternalPostMan.functions.__HEALTH__?.(
        payload,
        InternalPostMan.state.id,
      );
      return {
        ...base,
        details: details ?? null,
      };
    } catch (error) {
      return {
        ...base,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  },
  /** For hot reload: which lifecycle hooks this actor defines. */
  HOTINFO: () => {
    const InternalPostMan = internalPostMan();
    return {
      snapshot: typeof InternalPostMan.functions.__SNAPSHOT__ === "function",
      restore: typeof InternalPostMan.functions.__RESTORE__ === "function",
    };
  },
  /**
   * For hot reload: patch changed modules into this worker in place (`HotPatch.ts`). Then
   * `__HOTPATCHED__`, if defined, runs (for example to re-render with the new code).
   */
  HOTPATCH: async (
    payload: { modules: import("./HotPatch.ts").PatchModule[] },
  ) => {
    const { applyPatches } = await import("./HotPatch.ts");
    const result = await applyPatches(payload?.modules ?? []);
    if (result.status === "patched") {
      const InternalPostMan = internalPostMan();
      try {
        await InternalPostMan.functions.__HOTPATCHED__?.(
          { functions: result.functions ?? [] },
          InternalPostMan.state.id,
        );
      } catch (error) {
        LogChannel.log("postalservice", `__HOTPATCHED__ failed: ${error}`);
      }
    }
    return result;
  },
  SNAPSHOT: async (payload: unknown) => {
    const InternalPostMan = internalPostMan();
    return await InternalPostMan.functions.__SNAPSHOT__?.(
      payload,
      InternalPostMan.state.id,
    ) ?? null;
  },
  RESTORE: async (payload: unknown) => {
    const InternalPostMan = internalPostMan();
    await InternalPostMan.functions.__RESTORE__?.(
      payload,
      InternalPostMan.state.id,
    );
    return true;
  },
  // Negotiated transports (see Transport.ts): selection + scoped bidirectional signaling.
  TRANSPORTOFFER: (payload: TransportOffer) => handleTransportOffer(payload),
  TRANSPORTSIGNAL: (payload: { id: string; data: unknown }) =>
    handleTransportSignal(payload),
  TRANSPORTCANCEL: (payload: { id: string; reason?: string }) =>
    handleTransportCancel(payload),
  TRANSPORTS: (_payload: null) => listTransports(),
  ADDCONTACT: (payload: ActorId | ActorId[]) => {
    const InternalPostMan = internalPostMan();
    const ids = Array.isArray(payload) ? payload : [payload];
    for (const id of ids) {
      if (typeof id === "string" && id) {
        InternalPostMan.state.addressBook.add(id);
      }
    }
    LogChannel.log(
      "postmanNetwork",
      "contact added to addressbook",
      InternalPostMan.state.addressBook,
      "inside",
      InternalPostMan.state.id,
    );
    return true;
  },
  REMOVECONTACT: (payload: ActorId | ActorId[]) => {
    const InternalPostMan = internalPostMan();
    const ids = Array.isArray(payload) ? payload : [payload];
    for (const id of ids) {
      if (typeof id === "string" && id) {
        InternalPostMan.state.addressBook.delete(id);
      }
    }
    LogChannel.log(
      "postmanNetwork",
      "contact DEL, removed from addressbook",
      InternalPostMan.state.addressBook,
      "inside",
      InternalPostMan.state.id,
    );
    return true;
  },
} as const;
