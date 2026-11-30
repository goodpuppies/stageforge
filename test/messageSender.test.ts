import { runFunctions } from "../src/lib/shared.ts";
import { createActorId, type Message } from "../src/lib/types.ts";

Deno.test("dispatch preserves each message's sender across overlapping async handlers", async () => {
  const first = createActorId("first@00000000-0000-4000-8000-000000000001");
  const second = createActorId("second@00000000-0000-4000-8000-000000000002");
  const target = createActorId("target@00000000-0000-4000-8000-000000000003");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => release = resolve);
  const replies: Array<{ target: string; payload: unknown }> = [];
  const ctx = {
    PostMessage: (reply: { target: string; payload: unknown }) =>
      replies.push(reply),
  };
  const handlers = {
    READ: async (payload: string, message: Message) => {
      if (payload === "wait") await gate;
      return message.address.fm;
    },
  };
  const dispatch = (sender: typeof first, payload: string, id: string) =>
    runFunctions(
      {
        address: { fm: sender, to: target },
        type: `READ:${id}`,
        payload,
      },
      handlers,
      ctx,
    );
  const pending = dispatch(first, "wait", "first-call");
  await dispatch(second, "immediate", "second-call");
  release();
  await pending;
  if (
    replies.length !== 2 || replies[0].target !== second ||
    replies[0].payload !== second ||
    replies[1].target !== first || replies[1].payload !== first
  ) {
    throw new Error(
      `Incorrect sender or reply routing: ${JSON.stringify(replies)}`,
    );
  }
});
