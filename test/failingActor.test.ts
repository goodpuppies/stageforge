import { PostalService } from "../src/lib/PostalService.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

Deno.test("an actor whose module fails to load fails its creation at once", async () => {
  PostalService.actors.clear();
  const postal = new PostalService();
  const seen: { message: string; workerUrl?: string }[] = [];
  const previous = PostalService.onActorWorkerError;
  PostalService.onActorWorkerError = (event, workerUrl) => {
    event.preventDefault();
    seen.push({ message: event.message, workerUrl });
  };
  try {
    const started = performance.now();
    let error: unknown = null;
    try {
      await postal.add("./actors/failingActor.ts", import.meta.url);
    } catch (e) {
      error = e;
    }
    const ms = performance.now() - started;
    assert(error instanceof Error, "creation should reject");
    assert(error.message.includes("fails on purpose"), `error should carry the cause: ${error}`);
    assert(ms < 5_000, `should fail at once, not time out: took ${ms.toFixed(0)}ms`);
    assert(
      seen.some((e) => e.workerUrl?.endsWith("/test/actors/failingActor.ts")),
      `the host handler should get the worker's module: ${JSON.stringify(seen)}`,
    );
  } finally {
    PostalService.onActorWorkerError = previous;
    await postal.shutdownAll({ reason: "test", bestEffort: true, timeoutMs: 2_000 });
  }
});
