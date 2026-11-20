import { actorState, PostMan } from "../../src/mod.ts";

const state = actorState({ name: "topic-peer" });

new PostMan(
  state,
  {
    JOIN: (topic: string) => {
      PostMan.setTopic(topic);
      return true;
    },
    LEAVE: (topic: string) => {
      PostMan.delTopic(topic);
      return true;
    },
    CONTACTS: (_payload: null) => [...state.addressBook],
    WHOAMI: (_payload: null) => state.id,
    /** Message `target` through whatever route this hub has to it. */
    ASK: (target: string) =>
      PostMan.PostMessage({ target, type: "WHOAMI", payload: null }, true),
  } as const,
);
