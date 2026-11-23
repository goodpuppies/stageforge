import { actorState, PostMan } from "../../src/mod.ts";
import type { ActorId } from "../../src/lib/types.ts";

const state = actorState({
  name: "contactPeer",
  label: "",
});

new PostMan(state, {
  __INIT__: () => {},
  SET_LABEL: (label: string) => {
    state.label = label;
    return true;
  },
  JOIN: (topic: string) => {
    PostMan.setTopic(topic);
    return true;
  },
  SHARE: async (payload: { to: ActorId; contacts: ActorId | ActorId[] }) => {
    await PostMan.PostMessage({
      target: payload.to,
      type: "ADDCONTACT",
      payload: payload.contacts,
    }, true);
    return true;
  },
  PING: () => ({ label: state.label, id: state.id }),
  PING_REMOTE: (target: ActorId) =>
    PostMan.PostMessage({ target, type: "PING", payload: null }, true),
  ASK_PING: (payload: { via: ActorId; target: ActorId }) =>
    PostMan.PostMessage({ target: payload.via, type: "PING_REMOTE", payload: payload.target }, true),
  CONTACTS: () => [...state.addressBook],
} as const);
