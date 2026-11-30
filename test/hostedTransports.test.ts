import {
  type ActorId,
  IPCWorker,
  PostalService,
  type TransportInfo,
} from "../mod.ts";

function assert(value: unknown, detail: string): asserts value {
  if (!value) throw new Error(detail);
}

async function eventually(read: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (await read()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Transport cleanup did not finish");
}

type Opened = {
  id: string;
  kind: string;
  hello: { label: string; peer: ActorId };
};

for (const workerKind of [undefined, "process"] as const) {
  Deno.test(`hosted transport ownership and cleanup (${workerKind ?? "thread"})`, async () => {
    const postal = new PostalService().registerWorker("process", IPCWorker);
    PostalService.performanceLoggingActive = false;
    const call = <T>(target: ActorId, type: string, payload: unknown = null) =>
      postal.PostMessage({ target, type, payload }, true) as Promise<T>;
    const host = await postal.add(
      "./actors/hostedTransportPeer.ts",
      import.meta.url,
      undefined,
      workerKind,
    );
    const otherHost = await postal.add(
      "./actors/hostedTransportPeer.ts",
      import.meta.url,
      undefined,
      "process",
    );
    try {
      const a = await call<ActorId>(host, "SPAWN", "a");
      const b = await call<ActorId>(host, "SPAWN", "b");
      const c = await call<ActorId>(host, "SPAWN", "c");
      const remote = await call<ActorId>(otherHost, "SPAWN", "remote");
      await call(a, "WEBSOCKET");
      await call(remote, "WEBSOCKET");
      assert(
        !(await call<string[]>(b, "KINDS")).includes("websocket"),
        "Kind registration must be instance scoped",
      );
      assert(
        !(await call<string[]>(host, "KINDS")).includes("websocket"),
        "Hosted kinds must not modify the primary actor",
      );
      const [ab, cb, hc, ar] = await Promise.all([
        call<Opened>(a, "OPEN", { peer: b }),
        call<Opened>(c, "OPEN", { peer: b }),
        call<Opened>(host, "OPEN", { peer: c }),
        call<Opened>(a, "OPEN", { peer: remote }),
      ]);
      assert(
        ab.kind === "messageport" && cb.kind === "messageport" &&
          hc.kind === "messageport",
        "Same-worker transports use messageport",
      );
      assert(
        ar.kind === "websocket",
        "Separate processes must negotiate websocket",
      );
      assert(
        ab.hello.label === "b" && ab.hello.peer === a,
        "Negotiation must use the hosted actor identity",
      );
      assert(
        cb.hello.peer === c && hc.hello.peer === host,
        "Same-purpose acceptors must remain independent",
      );
      assert(
        ar.hello.label === "remote" && ar.hello.peer === a,
        "IPC transport negotiation must retain the actor identity",
      );
      const lists = await Promise.all(
        [a, b, c, host].map((id) => call<TransportInfo[]>(id, "TRANSPORTS")),
      );
      assert(
        lists.map((list) => list.length).join() === "2,2,2,1",
        "Each actor must list only its own connections",
      );
      await call(host, "DROP", 0);
      await eventually(async () =>
        await call(b, "CLOSED", ab.id) === true &&
        await call(remote, "CLOSED", ar.id) === true
      );
      for (
        const [actor, transport, label] of [[c, cb, "b"], [
          host,
          hc,
          "c",
        ]] as const
      ) {
        const reply = await call<{ label: string; value: string }>(
          actor,
          "PING",
          { id: transport.id, value: "still alive" },
        );
        assert(
          reply.label === label && reply.value === "still alive",
          "Disposing a sibling must leave other connections usable",
        );
      }
      await postal.shutdown(host);
      await eventually(async () =>
        (await call<TransportInfo[]>(remote, "TRANSPORTS")).length === 0
      );
    } finally {
      await postal.shutdown(host, { bestEffort: true });
      await postal.shutdown(otherHost, { bestEffort: true });
    }
  });
}
