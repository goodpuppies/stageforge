import { actorState, type Message, PostMan } from "../../mod.ts";

let stopped = 0;
const delegates: PostMan[] = [];
const host: PostMan = new PostMan(actorState({ name: "hostedPeer" }), {
  SPAWN: async () => {
    const state = actorState({ name: "delegate", value: delegates.length });
    const delegate: PostMan = new PostMan(state, {
      READ: async (payload: { wait?: number } | null, message: Message) => {
        if (payload?.wait) {
          await new Promise((resolve) => setTimeout(resolve, payload.wait));
        }
        return {
          value: state.value,
          sender: message.address.fm,
          id: delegate.id,
        };
      },
      CALL: (payload: { target: string }) =>
        delegate.client<{ READ: (payload: null) => unknown }>(
          payload.target as never,
        ).READ(),
      SELF: () =>
        delegate.client<{ READ: (payload: null) => unknown }>(delegate.id)
          .READ(),
      FAIL: () => {
        throw new Error("delegate failure");
      },
      SET: (payload: number) => state.value = payload,
      __HEALTH__: () => ({ value: state.value }),
      __SHUTDOWN__: () => {
        stopped++;
      },
    });
    delegates.push(delegate);
    await delegate.ready;
    return delegate.id;
  },
  CALL: (payload: { target: string }) =>
    host.client<{ READ: (payload: null) => unknown }>(payload.target as never)
      .READ(),
  DISPOSE: async (payload: { index: number }) => {
    await delegates[payload.index].dispose();
    return true;
  },
  FAIL_SPAWN: async () => {
    const delegate: PostMan = new PostMan(
      actorState({ name: "failedDelegate" }),
      {
        __INIT__: () => {
          throw new Error("init failure");
        },
      },
    );
    try {
      await delegate.ready;
    } catch {
      return delegate.id;
    }
    throw new Error("Expected initialization to fail");
  },
  STOPPED: () => stopped,
  STATIC_CALL: (payload: { target: string }) =>
    PostMan.client<{ READ: (payload: null) => unknown }>(
      payload.target as never,
    ).READ(),
});
