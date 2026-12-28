import type { SharedSnapshot } from "./SharedState.ts";
import type { PostMan } from "./PostMan.ts";
import {
  type ActorId,
  createActorId,
  System,
  type TopicName,
} from "./types.ts";
import { getLogger } from "@logtape/logtape";
import { randomUUID } from "./utils.ts";
import { setLocalProcessId, type TransportOffer } from "./Transport.ts";

const postmanLog = getLogger(["stageforge", "postman"]);
const networkLog = getLogger(["stageforge", "network"]);

type LogControlHook = {
  setLevel: (category: string | readonly string[], level: string) => unknown;
  resetLevels: () => unknown;
  getConfig: () => unknown;
};

function getLogControlHook(): LogControlHook | null {
  const hook = (globalThis as Record<string, unknown>).__petplayLogControl;
  if (
    hook && typeof hook === "object" &&
    typeof (hook as LogControlHook).setLevel === "function" &&
    typeof (hook as LogControlHook).getConfig === "function"
  ) {
    return hook as LogControlHook;
  }
  return null;
}

//default actor functions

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

async function evaluateActorJs(code: string, state: unknown, postman: PostMan) {
  const names = ["state", "PostMan", "globalThis"];
  const values = [state, postman, globalThis];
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
  postman: PostMan,
  payload: unknown,
  closeWorker: boolean,
): Promise<true> {
  const InternalPostMan = postman;
  postmanLog.debug("Running actor shutdown hook for {actorId}", {
    actorId: InternalPostMan.state.id,
  });
  await InternalPostMan.functions.__SHUTDOWN__?.(
    payload,
    InternalPostMan.state.id,
  );
  for (const shared of postman.shared.values()) shared.stop();
  postman.stopKeepalive();
  postman.transports.dispose();
  if (closeWorker && !postman.hosted) {
    // runFunctions posts the callback response after this function resolves.
    // Closing on the next task lets that acknowledgement reach the parent first.
    setTimeout(() => {
      postmanLog.debug("Actor shutdown complete; closing worker {actorId}", {
        actorId: InternalPostMan.state.id,
      });
      globalThis.close();
    }, 0);
  }
  return true;
}

export function createDefaultActorFunctions(postman: PostMan) {
  return {
    FORGET_HOSTED: (
      payload: { actorId: ActorId },
      message: import("./types.ts").Message,
    ) => {
      if (message.address.fm !== System) {
        throw new Error("FORGET_HOSTED is local hub only");
      }
      return postman.forgetHosted(payload.actorId);
    },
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
      const InternalPostMan = postman;
      const rawId = payload?.actorId ??
        `${InternalPostMan.state?.name}@${randomUUID()}`;
      InternalPostMan.state.id = createActorId(rawId);
      const callbackKey = payload?.callbackKey || "";
      InternalPostMan.PostMessage({
        target: System,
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
      postmanLog.debug("initialized actor {actorId}", {
        actorId: InternalPostMan.state.id,
        args: payload?.originalPayload ?? null,
      });
    },
    EVALJS: async (payload: { code?: string } | null) => {
      const InternalPostMan = postman;
      const code = payload?.code;
      if (typeof code !== "string" || code.trim().length === 0) {
        return {
          ok: false,
          error: "EVALJS requires a non-empty `code` string",
        };
      }
      return await evaluateActorJs(code, InternalPostMan.state, postman);
    },
    // Internal lifecycle messages. Callers shut actors down with
    // `postal.shutdown(id)` / `PostMan.shutdown(id)`; these are the wire protocol
    // underneath (and the only path to a peer reachable just by message).
    // Native actors (stageforge-actor, petplay_ovrdriver) match these names too.
    /** Runs `__SHUTDOWN__` and closes transports; the worker stays up. */
    SHUTDOWN: (payload: unknown) => runShutdownHook(postman, payload, false),
    /** As SHUTDOWN, then closes the worker once the acknowledgement is sent. */
    SHUTDOWN_AND_CLOSE: (payload: unknown) =>
      runShutdownHook(postman, payload, true),
    HEALTH: async (payload: unknown) => {
      const InternalPostMan = postman;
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
      const InternalPostMan = postman;
      return {
        snapshot: typeof InternalPostMan.functions.__SNAPSHOT__ === "function",
        restore: typeof InternalPostMan.functions.__RESTORE__ === "function",
        replace: typeof InternalPostMan.functions.__HOTREPLACE__ === "function",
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
        const InternalPostMan = postman;
        try {
          await InternalPostMan.functions.__HOTPATCHED__?.(
            { functions: result.functions ?? [] },
            InternalPostMan.state.id,
          );
        } catch (error) {
          postmanLog.error("__HOTPATCHED__ failed on {actorId}: {error}", {
            actorId: InternalPostMan.state.id,
            error,
          });
        }
      }
      return result;
    },
    SNAPSHOT: async (payload: unknown) => {
      const InternalPostMan = postman;
      const own = async () =>
        await InternalPostMan.functions.__SNAPSHOT__?.(
          payload,
          InternalPostMan.state.id,
        ) ?? null;
      if (postman.shared.size === 0) return await own();
      const shared = Object.fromEntries(
        [...postman.shared].map(([key, state]) => [key, state.snapshot()]),
      );
      return {
        __shared: shared,
        own: await own().catch((error) => {
          postmanLog.error("__SNAPSHOT__ failed on {actorId}: {error}", {
            actorId: InternalPostMan.state.id,
            error,
          });
          return null;
        }),
      };
    },
    RESTORE: async (payload: unknown) => {
      const InternalPostMan = postman;
      let own = payload;
      if (payload && typeof payload === "object" && "__shared" in payload) {
        const kept = payload as { __shared: Record<string, SharedSnapshot | null>; own: unknown };
        for (const [key, snapshot] of Object.entries(kept.__shared)) {
          if (snapshot) postman.shared.get(key)?.restore(snapshot);
        }
        own = kept.own;
        if (own == null) return true;
      }
      await InternalPostMan.functions.__RESTORE__?.(
        own,
        InternalPostMan.state.id,
      );
      return true;
    },
    // Negotiated transports (see Transport.ts): selection + scoped bidirectional signaling.
    TRANSPORTOFFER: (
      payload: TransportOffer,
      message: import("./types.ts").Message,
    ) => postman.transports.handleOffer(payload, message.address.fm),
    TRANSPORTSIGNAL: (
      payload: { id: string; data: unknown },
      message: import("./types.ts").Message,
    ) => postman.transports.handleSignal(payload, message.address.fm),
    TRANSPORTCANCEL: (
      payload: { id: string; reason?: string },
      message: import("./types.ts").Message,
    ) => postman.transports.handleCancel(payload, message.address.fm),
    TRANSPORTS: (_payload: null) => postman.transports.list(),
    ADDCONTACT: (payload: ActorId | ActorId[]) => {
      const InternalPostMan = postman;
      const ids = Array.isArray(payload) ? payload : [payload];
      for (const id of ids) {
        if (typeof id === "string" && id) {
          InternalPostMan.state.addressBook.add(id);
        }
      }
      networkLog.debug("contact added to addressbook on {actorId}", {
        actorId: InternalPostMan.state.id,
        addressBookSize: InternalPostMan.state.addressBook.size,
      });
      return true;
    },
    /**
     * A contact left: it stopped, its worker died, or it stopped answering the keepalive.
     * Runs `__CONTACTREMOVED__(id)` for each contact that was in the addressbook.
     */
    REMOVECONTACT: async (payload: ActorId | ActorId[]) => {
      const InternalPostMan = postman;
      await InternalPostMan.removeContacts(Array.isArray(payload) ? payload : [payload]);
      networkLog.debug("contact removed from addressbook on {actorId}", {
        actorId: InternalPostMan.state.id,
        addressBookSize: InternalPostMan.state.addressBook.size,
      });
      return true;
    },
    /** Keepalive probe; any answer means the actor is there. */
    PING: () => true,
    SET_LOG_LEVEL: (
      payload: { category?: string | string[]; level?: string; reset?: boolean } | null,
    ) => {
      const hook = getLogControlHook();
      if (!hook) return { ok: false, reason: "no-log-hook" };
      if (payload?.reset) return { ok: true, config: hook.resetLevels() };
      if (!payload?.level) throw new Error("SET_LOG_LEVEL requires `level`");
      return {
        ok: true,
        config: hook.setLevel(payload.category ?? "", payload.level),
      };
    },
    GET_LOG_CONFIG: () => {
      const hook = getLogControlHook();
      return hook ? { ok: true, config: hook.getConfig() } : { ok: false, reason: "no-log-hook" };
    },
  } as const;
}

function hostedTransportUnavailable(): never {
  throw new Error(
    "Negotiated transports for hosted actors are not implemented yet",
  );
}
