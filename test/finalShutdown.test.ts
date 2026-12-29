import { PostalService } from "../src/lib/PostalService.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const mod = new URL("../src/mod.ts", import.meta.url).href;

// Writes a file when shut down, so the test sees which actors were.
const source = `
import { actorState, PostMan } from "${mod}";
const state = actorState({ name: "closing" });
new PostMan(state, {
  __INIT__: () => {},
  __SNAPSHOT__: () => ({}),
  __SHUTDOWN__: (p: { reason: string }) => {
    Deno.writeTextFileSync(new URL("./log.txt", import.meta.url), p.reason + "\\n", { append: true });
  },
});
`;

async function rejection(promise: Promise<unknown>): Promise<string> {
  return await promise.then(() => "", (error) => String(error));
}

Deno.test("a final shutdown includes actors being created and allows no new ones", async () => {
  const dir = await Deno.makeTempDir({ prefix: "stageforge-final-" });
  await Deno.writeTextFile(`${dir}/actor.ts`, source);
  await Deno.writeTextFile(`${dir}/log.txt`, "");
  const url = `file://${dir}/actor.ts`;
  PostalService.actors.clear();
  const postal = new PostalService();
  try {
    const first = await postal.add(url);
    const creating = postal.add(url); // still starting when the shutdown begins
    await postal.shutdownAll({ reason: "final", final: true, terminate: false, timeoutMs: 2_000 });
    await creating;
    assert(
      await Deno.readTextFile(`${dir}/log.txt`) === "final\nfinal\n",
      "both actors ran __SHUTDOWN__",
    );

    const refused = await rejection(postal.add(url));
    assert(refused.includes("shutting down"), `a new actor is refused: ${refused}`);
    const reload = await rejection(postal.reload(first));
    assert(reload.includes("shutting down"), `a reload is refused: ${reload}`);
  } finally {
    for (const { worker } of PostalService.actors.values()) worker.terminate();
    PostalService.actors.clear();
    await Deno.remove(dir, { recursive: true });
  }
});
