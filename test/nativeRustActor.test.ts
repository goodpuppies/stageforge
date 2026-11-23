import { PostalService } from "../src/lib/PostalService.ts";
import { attachNativeSubprocess } from "../src/lib/NativeStdioProxy.ts";
import { System } from "../src/lib/types.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

Deno.test({
  name: "Rust subprocess actor via NativeStdioProxy: RPC, errors, push messages, and shutdown",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const rustDir = new URL("../rust", import.meta.url).pathname;
    const build = await new Deno.Command("cargo", {
      args: ["build", "--example", "echo_actor"],
      cwd: rustDir,
      stdout: "inherit",
      stderr: "inherit",
    }).output();
    assert(build.success, "cargo build --example echo_actor failed");

    const ext = Deno.build.os === "windows" ? ".exe" : "";
    const bin = `${rustDir}/target/debug/examples/echo_actor${ext}`;

    PostalService.actors.clear();
    let pushedResolve!: (v: unknown) => void;
    const pushedPromise = new Promise<unknown>((r) => pushedResolve = r);

    const postal = new PostalService({
      PUSHED: (payload: unknown) => {
        pushedResolve(payload);
        return true;
      },
    });

    const { actorId, proxy, exited } = await attachNativeSubprocess(postal, { cmd: bin });
    try {
      assert(actorId.startsWith("rustEcho@"), `unexpected actorId: ${actorId}`);

      // 1) Round-trip RPC
      const echoed = await postal.PostMessage({
        target: actorId,
        type: "ECHO",
        payload: { hello: "world", n: 42 },
      }, true) as { hello: string; n: number };
      assert(echoed.hello === "world" && echoed.n === 42, `bad echo: ${JSON.stringify(echoed)}`);

      // 2) Built-in __HEALTH__
      const health = await postal.PostMessage({
        target: actorId,
        type: "__HEALTH__",
      }, true) as { id: string; name: string };
      assert(health.id === actorId && health.name === "rustEcho", `bad health: ${JSON.stringify(health)}`);

      // 3) Handler error propagates cleanly as rejection
      let failed = false;
      try {
        await postal.PostMessage({ target: actorId, type: "FAIL", payload: "boom" }, true);
      } catch (err) {
        failed = String(err).includes("boom");
      }
      assert(failed, "expected FAIL handler to reject with 'boom'");

      // 4) Background thread in Rust pushes a StageForge message back to System
      await postal.PostMessage({
        target: actorId,
        type: "PUSH_TO",
        payload: { target: System, value: "from-rust-thread" },
      }, true);
      const pushed = await pushedPromise as { from: string; value: string };
      assert(
        pushed.from === actorId && pushed.value === "from-rust-thread",
        `bad push: ${JSON.stringify(pushed)}`,
      );

      // 5) Clean SHUTDOWN exits subprocess with code 0
      await postal.PostMessage({ target: actorId, type: "SHUTDOWN" }, true);
      const status = await exited;
      assert(status.code === 0, `expected exit code 0, got ${status.code}`);
    } finally {
      proxy.terminate();
    }
  },
});
