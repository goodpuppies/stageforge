// Records contacts that leave, and creates children (test/leave.test.ts).
import { actorState, PostMan } from "../../src/mod.ts";
import type { ActorId } from "../../src/lib/types.ts";

// Short keepalive so the test sees it act.
PostMan.keepalive = { quietMs: 150, timeoutMs: 1_000, checkMs: 50 };

const state = actorState({ name: "leavePeer", removed: [] as string[] });

new PostMan(state, {
  __INIT__: () => {},
  __CONTACTREMOVED__: (id: ActorId) => {
    state.removed.push(id);
  },
  CONTACTS: () => [...state.addressBook],
  REMOVED: () => state.removed,
  SPAWN: async (payload: { owned: boolean }) =>
    String(
      await PostMan.create("./leavePeer.ts", import.meta.url, {
        owned: payload.owned,
      }),
    ),
});
