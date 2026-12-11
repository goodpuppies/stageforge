// Records contacts that leave, and creates children (test/leave.test.ts).
import { actorState, PostMan } from "../../src/mod.ts";
import type { ActorId } from "../../src/lib/types.ts";

// Short keepalive so the test sees it act.
PostMan.keepalive = { quietMs: 150, timeoutMs: 1_000, checkMs: 50 };

const state = actorState({
  name: "leavePeer",
  removed: [] as string[],
  heard: [] as string[],
});

const postman = new PostMan(state, {
  __INIT__: () => {},
  __CONTACTREMOVED__: (id: ActorId) => {
    state.removed.push(id);
  },
  CONTACTS: () => [...state.addressBook],
  REMOVED: () => state.removed,
  HEARD: () => state.heard,
  FIND: async (name: string) => await PostMan.find(name),
  PING_LOCAL: (on: boolean) => {
    PostMan.keepalive = { ...PostMan.keepalive!, pingLocal: on };
    return true;
  },
  /** Blocks this worker, like a long GC pause. */
  BLOCK: (ms: number) => {
    const until = Date.now() + ms;
    while (Date.now() < until) { /* busy */ }
    return true;
  },
  OWN_CREATED: (on: boolean) => {
    postman.ownsCreated = on;
    return true;
  },
  // A URL object on purpose: `create` has to turn it into a string for the hub.
  SPAWN: async (payload: { owned?: boolean }) =>
    String(
      await PostMan.create(
        new URL("./leavePeer.ts", import.meta.url),
        undefined,
        payload.owned === undefined ? undefined : { owned: payload.owned },
      ),
    ),
});

postman.onContactRemoved((id) => state.heard.push(id));
