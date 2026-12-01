import { actorState, type ActorId, PostMan } from "../../src/mod.ts";

const state = actorState({ name: "forward-caller" });

new PostMan(
  state,
  {
    /** Calls `target` with a callback and reports how it went, instead of throwing. */
    CALL: async (target: ActorId) => {
      const started = performance.now();
      try {
        const value = await PostMan.PostMessage({ target, type: "ECHO", payload: "hi" }, true);
        return { ok: true, value, ms: performance.now() - started };
      } catch (error) {
        return { ok: false, error: String(error), ms: performance.now() - started };
      }
    },
  } as const,
);
