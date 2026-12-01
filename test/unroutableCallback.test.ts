import { PostalService } from "../src/lib/PostalService.ts";
import { IPCWorker } from "../src/lib/IPCWorker.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

type CallResult = { ok: boolean; value?: unknown; error?: string; ms: number };

Deno.test("a callback to a child-process actor that was shut down fails fast", async () => {
  PostalService.actors.clear();
  const postal = new PostalService();
  postal.registerWorker("process", IPCWorker);
  const caller = await postal.add("./actors/forwardCaller.ts", import.meta.url);
  const echo = await postal.add("./actors/processEcho.ts", import.meta.url, undefined, "process");
  try {
    const before = await postal.PostMessage({ target: caller, type: "CALL", payload: echo }, true) as CallResult;
    assert(before.ok && before.value === "hi", `live call should succeed: ${JSON.stringify(before)}`);

    // Process exit shuts actors down without terminating in-process workers.
    await postal.shutdown(echo, { terminate: false, bestEffort: true, timeoutMs: 5_000 });
    assert(!PostalService.actors.has(echo), "an ended child process should no longer be routable");

    const after = await postal.PostMessage({ target: caller, type: "CALL", payload: echo }, true) as CallResult;
    assert(!after.ok, `call to a shut-down actor should fail: ${JSON.stringify(after)}`);
    assert(after.error?.includes("not found"), `error should name the missing actor: ${after.error}`);
    assert(after.ms < 1_000, `should fail fast, took ${after.ms.toFixed(0)}ms`);
  } finally {
    await postal.shutdownAll({ reason: "test", bestEffort: true, timeoutMs: 2_000 });
  }
});
