import { IPCWorker, PostalService } from "../mod.ts";
import { type ActorId, System } from "../src/lib/types.ts";

function assert(value: unknown, detail: string): asserts value {
  if (!value) throw new Error(detail);
}

for (const workerKind of [undefined, "process"] as const) {
  Deno.test(`PostMan instances: identity, handlers and lifecycle (${workerKind ?? "thread"})`, async () => {
    const postal = new PostalService();
    postal.registerWorker("process", IPCWorker);
    PostalService.performanceLoggingActive = false;
    const call = <T>(target: ActorId, type: string, payload: unknown = null) =>
      postal.PostMessage({ target, type, payload }, true) as Promise<T>;
    const host = await postal.add(
      "./actors/hostedPeer.ts",
      import.meta.url,
      undefined,
      workerKind,
    );
    try {
      const first = await call<ActorId>(host, "SPAWN");
      const second = await call<ActorId>(host, "SPAWN");
      assert(first !== second, "Each instance needs a distinct identity");
      const entries = PostalService.actors;
      assert(
        entries.get(first)?.worker === entries.get(host)?.worker,
        "Delegate must share its host worker",
      );
      assert(
        entries.get(first)?.hostActorId === host,
        "Hub must record the host",
      );
      type Reply = { value: number; sender: ActorId; id: ActorId };
      const [a, b] = await Promise.all([
        call<Reply>(first, "READ", { wait: 10 }),
        call<Reply>(second, "READ"),
      ]);
      assert(
        a.id === first && a.value === 0 && b.id === second && b.value === 1,
        "State/handler isolation",
      );
      assert(
        a.sender === System && b.sender === System,
        "Incoming message identity",
      );
      const peerReply = await call<Reply>(first, "CALL", { target: second });
      assert(
        peerReply.sender === first,
        "Instance client must retain its sending actor",
      );
      for (const type of ["CALL", "STATIC_CALL"]) {
        const reply = await call<Reply>(host, type, { target: second });
        assert(reply.sender === host, `${type} must send as the primary actor`);
      }
      const selfReply = await call<Reply>(second, "SELF");
      assert(
        selfReply.sender === second,
        "Self requests must not be mistaken for replies",
      );
      const health = await call<
        { actorId: ActorId; details: { value: number } }
      >(
        second,
        "HEALTH",
      );
      assert(
        health.actorId === second && health.details.value === 1,
        "Default handlers must bind to the instance",
      );
      let rejected = false;
      try {
        await call(first, "FAIL");
      } catch {
        rejected = true;
      }
      assert(rejected, "Handler errors must reject the correct caller");
      await call(host, "DISPOSE", { index: 0 });
      assert(!entries.has(first), "Disposed delegate must be removed");
      assert(
        await call(host, "STOPPED") === 1,
        "Delegate shutdown hook must run once",
      );
      assert(
        (await call<Reply>(second, "READ")).value === 1,
        "Sibling must survive disposal",
      );
      const failed = await call<ActorId>(host, "FAIL_SPAWN");
      assert(
        !entries.has(failed),
        "Failed initialization must remove its hub route",
      );
      let reloadRejected = false;
      try {
        await postal.reload(second);
      } catch {
        reloadRejected = true;
      }
      assert(
        reloadRejected,
        "Hosted identities must not reload their shared worker independently",
      );
      await postal.shutdown(host);
      assert(
        !entries.has(host) && !entries.has(second),
        "Host shutdown must remove its delegates",
      );
    } finally {
      await postal.shutdown(host, { bestEffort: true });
    }
  });
}
