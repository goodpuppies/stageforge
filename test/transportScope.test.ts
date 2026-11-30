import {
  closedSignal,
  createActorId,
  type KindConnection,
  type TransportEndpoint,
  TransportScope,
} from "../mod.ts";

Deno.test("disposing a transport scope cancels setup and closes late connections", async () => {
  const ids = [
    createActorId("a@00000000-0000-4000-8000-000000000001"),
    createActorId("b@00000000-0000-4000-8000-000000000002"),
  ];
  const scopes: TransportScope[] = [];
  const endpoint = (i: number): TransportEndpoint => ({
    id: () => ids[i],
    post: async (_target, type, payload) => {
      if (type !== "TRANSPORTOFFER") throw new Error(type);
      return scopes[1 - i].handleOffer(payload as never, ids[i]) as never;
    },
    postNoReply: (_target, type, payload) => {
      if (type === "TRANSPORTCANCEL") {
        scopes[1 - i].handleCancel(payload as never, ids[i]);
      } else if (type === "TRANSPORTSIGNAL") {
        scopes[1 - i].handleSignal(payload as never, ids[i]);
      }
    },
  });
  scopes.push(new TransportScope(endpoint(0)), new TransportScope(endpoint(1)));
  const finish: Array<(connection: KindConnection) => void> = [];
  let started!: () => void;
  const bothStarted = new Promise<void>((resolve) => started = resolve);
  for (const scope of scopes) {
    scope.registerKind({
      kind: "delayed",
      preferListener: "responder",
      listenReach: () => "network",
      connectReach: () => "network",
      establish: () =>
        new Promise((resolve) => {
          finish.push(resolve);
          if (finish.length === 2) started();
        }),
    });
    scope.accept("test", () => {
      throw new Error("Cancelled transport must not be delivered");
    });
  }
  const open = scopes[0].open(ids[1], { purpose: "test", kinds: ["delayed"] });
  await bothStarted;
  scopes[0].dispose("owner removed");
  let failed = false;
  try {
    await open;
  } catch {
    failed = true;
  }
  if (!failed) {
    throw new Error(
      "Cancellation must reject open without waiting for establishment",
    );
  }
  let closed = 0;
  const closing: Promise<string | undefined>[] = [];
  for (const resolve of finish) {
    const { closed: done, end } = closedSignal();
    closing.push(done);
    resolve({
      connection: {},
      closed: done,
      close: (reason) => {
        closed++;
        end(reason);
      },
    });
  }
  await Promise.all(closing);
  if (closed !== 2 || scopes.some((scope) => scope.list().length !== 0)) {
    throw new Error("Late connection escaped cancellation");
  }
  scopes[1].dispose();
});
