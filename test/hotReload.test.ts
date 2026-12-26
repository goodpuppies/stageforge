import { PostalService } from "../src/lib/PostalService.ts";
import type { ActorId } from "../src/lib/types.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function until(
  check: () => boolean,
  what: string,
  ms = 15_000,
): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const mod = new URL("../src/mod.ts", import.meta.url).href;

// Snapshot hooks: opts in, and keeps `count` across a reload.
const reloadable = `
import { actorState, PostMan } from "${mod}";
import { VERSION } from "./helper.ts";
const state = actorState({ name: "hotCounter", count: 0 });
new PostMan(state, {
  __INIT__: () => {},
  BUMP: () => ({ version: VERSION, count: ++state.count }),
  __SNAPSHOT__: () => ({ count: state.count }),
  __RESTORE__: (snap: { count: number }) => { state.count = snap.count; },
});
`;
// No hooks: must be left running and reported instead.
const plain = `
import { actorState, PostMan } from "${mod}";
import { VERSION } from "./helper.ts";
const state = actorState({ name: "hotPlain" });
new PostMan(state, { __INIT__: () => {}, VERSION: () => VERSION });
`;

Deno.test("hot reload follows the module graph and keeps snapshot state", async () => {
  const dir = await Deno.makeTempDir({
    dir: new URL(".", import.meta.url).pathname,
    prefix: "hot-",
  });
  const helper = `${dir}/helper.ts`;
  await Deno.writeTextFile(helper, `export const VERSION = "v1";\n`);
  await Deno.writeTextFile(`${dir}/counter.ts`, reloadable);
  await Deno.writeTextFile(`${dir}/plain.ts`, plain);

  PostalService.actors.clear();
  const postal = new PostalService();
  const lines: string[] = [];
  const call = (target: ActorId, type: string) =>
    postal.PostMessage({ target, type, payload: null }, true) as Promise<
      unknown
    >;
  let hot: Awaited<ReturnType<PostalService["enableHotReload"]>> | null = null;
  try {
    const counter = await postal.add(`file://${dir}/counter.ts`);
    const plainId = await postal.add(`file://${dir}/plain.ts`);
    hot = await postal.enableHotReload({
      log: (line) => lines.push(line),
      debounceMs: 50,
    });

    assert(
      JSON.stringify(await call(counter, "BUMP")) ===
        `{"version":"v1","count":1}`,
      "v1 first",
    );
    await call(counter, "BUMP");

    // A dependency of both actors changes.
    await Deno.writeTextFile(helper, `export const VERSION = "v2";\n`);
    await until(
      () => lines.some((l) => l.includes(`reloaded ${counter}`)),
      "counter reload",
    );
    const after = await call(counter, "BUMP") as {
      version: string;
      count: number;
    };
    assert(after.version === "v2", `new code runs: ${JSON.stringify(after)}`);
    assert(
      after.count === 3,
      `snapshot state survives: ${JSON.stringify(after)}`,
    );
    // Actors are handled one after another, in no fixed order.
    await until(
      () => lines.some((l) => l.includes(`${plainId} has no __SNAPSHOT__`)),
      `actor without hooks is reported: ${lines.join(" | ")}`,
    );
    assert(
      await call(plainId, "VERSION") === "v1",
      "actor without hooks keeps running old code",
    );

    // A change that does not parse must not take the actor down.
    lines.length = 0;
    await Deno.writeTextFile(helper, `export const VERSION = (;\n`);
    await until(
      () => lines.some((l) => l.includes("does not load")),
      "parse error report",
    );
    const still = await call(counter, "BUMP") as {
      version: string;
      count: number;
    };
    assert(
      still.version === "v2" && still.count === 4,
      `old actor still serves: ${JSON.stringify(still)}`,
    );

    // Fixing it reloads again.
    lines.length = 0;
    await Deno.writeTextFile(helper, `export const VERSION = "v3";\n`);
    await until(
      () => lines.some((l) => l.includes(`reloaded ${counter}`)),
      "reload after fix",
    );
    const fixed = await call(counter, "BUMP") as {
      version: string;
      count: number;
    };
    assert(
      fixed.version === "v3" && fixed.count === 5,
      `fixed: ${JSON.stringify(fixed)}`,
    );
  } finally {
    hot?.stop();
    await postal.shutdownAll({ bestEffort: true, timeoutMs: 2_000 });
    PostalService.actors.clear();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("hot reload waits for the check command to pass", async () => {
  const dir = await Deno.makeTempDir({
    dir: new URL(".", import.meta.url).pathname,
    prefix: "hot-",
  });
  const helper = `${dir}/helper.ts`;
  await Deno.writeTextFile(helper, `export const VERSION = "v1";\n`);
  await Deno.writeTextFile(`${dir}/counter.ts`, reloadable);
  await Deno.writeTextFile(`${dir}/check`, "fail");

  PostalService.actors.clear();
  const postal = new PostalService();
  const lines: string[] = [];
  const call = (target: ActorId, type: string) =>
    postal.PostMessage({ target, type, payload: null }, true) as Promise<
      unknown
    >;
  let hot: Awaited<ReturnType<PostalService["enableHotReload"]>> | null = null;
  try {
    const counter = await postal.add(`file://${dir}/counter.ts`);
    hot = await postal.enableHotReload({
      log: (line) => lines.push(line),
      debounceMs: 50,
      check: [
        Deno.execPath(),
        "eval",
        `Deno.exit(Deno.readTextFileSync(${
          JSON.stringify(`${dir}/check`)
        }) === "ok" ? 0 : 1)`,
      ],
    });
    await call(counter, "BUMP");

    // Parses fine, but the check fails: the running actor keeps its code.
    await Deno.writeTextFile(helper, `export const VERSION = "v2";\n`);
    await until(
      () => lines.some((l) => l.includes("failed")),
      "check failure report",
    );
    const blocked = await call(counter, "BUMP") as {
      version: string;
      count: number;
    };
    assert(
      blocked.version === "v1" && blocked.count === 2,
      `blocked: ${JSON.stringify(blocked)}`,
    );

    // Check passes on the next change, here to a file no actor has loaded yet: the change that
    // failed goes with it.
    await Deno.writeTextFile(helper, `export { VERSION } from "./added.ts";\n`);
    await until(
      () => lines.filter((l) => l.includes("failed")).length === 2,
      "second check failure",
    );
    await Deno.writeTextFile(`${dir}/check`, "ok");
    await Deno.writeTextFile(`${dir}/added.ts`, `export const VERSION = "v3";\n`);
    await until(
      () => lines.some((l) => l.includes(`reloaded ${counter}`)),
      "reload after check passes",
    );
    const after = await call(counter, "BUMP") as {
      version: string;
      count: number;
    };
    assert(
      after.version === "v3" && after.count === 3,
      `after: ${JSON.stringify(after)}`,
    );
  } finally {
    hot?.stop();
    await postal.shutdownAll({ bestEffort: true, timeoutMs: 2_000 });
    PostalService.actors.clear();
    await Deno.remove(dir, { recursive: true });
  }
});

// No snapshot hooks: a function-body change is patched in place, module state survives.
const patchable = `
import { actorState, PostMan } from "${mod}";
import { describe } from "./helper.ts";
const state = actorState({ name: "hotPatched", patchedCalls: 0 });
let calls = 0;
new PostMan(state, {
  __INIT__: () => {},
  CALL: () => describe(++calls),
  PATCHED: () => state.patchedCalls,
  __HOTPATCHED__: () => { state.patchedCalls++; },
});
`;

Deno.test("hot reload patches function changes in place", async () => {
  const dir = await Deno.makeTempDir({
    dir: new URL(".", import.meta.url).pathname,
    prefix: "hot-",
  });
  const helper = `${dir}/helper.ts`;
  await Deno.writeTextFile(
    helper,
    `export function describe(n: number): string {\n  return "v1 " + n;\n}\n`,
  );
  await Deno.writeTextFile(`${dir}/actor.ts`, patchable);

  PostalService.actors.clear();
  const postal = new PostalService();
  const lines: string[] = [];
  const call = (target: ActorId, type: string) =>
    postal.PostMessage({ target, type, payload: null }, true) as Promise<
      unknown
    >;
  let hot: Awaited<ReturnType<PostalService["enableHotReload"]>> | null = null;
  try {
    const actor = await postal.add(`file://${dir}/actor.ts`);
    hot = await postal.enableHotReload({
      log: (line) => lines.push(line),
      debounceMs: 50,
    });
    assert(await call(actor, "CALL") === "v1 1", "v1 first");

    await Deno.writeTextFile(
      helper,
      `export function describe(n: number): string {\n  return "v2 " + n;\n}\n`,
    );
    await until(
      () => lines.some((l) => l.includes(`patched ${actor}`)),
      "patch",
    );
    assert(
      lines.some((l) => l.includes(`patched ${actor} (describe)`)),
      `names the changed function: ${lines.join(" | ")}`,
    );
    assert(await call(actor, "CALL") === "v2 2", "new code, module state kept");
    assert(await call(actor, "PATCHED") === 1, "__HOTPATCHED__ ran");

    // A new export is a top-level change: refused, and without __SNAPSHOT__ only reported.
    lines.length = 0;
    await Deno.writeTextFile(
      helper,
      `export function describe(n: number): string {\n  return "v3 " + n;\n}\nexport const extra = 1;\n`,
    );
    await until(
      () => lines.some((l) => l.includes("restart to apply")),
      "refusal",
    );
    assert(
      lines.some((l) => l.includes("top-level code changed")),
      `says why: ${lines.join(" | ")}`,
    );
    assert(await call(actor, "CALL") === "v2 3", "old code still runs");
  } finally {
    hot?.stop();
    await postal.shutdownAll({ bestEffort: true, timeoutMs: 2_000 });
    PostalService.actors.clear();
    await Deno.remove(dir, { recursive: true });
  }
});

// An owner that makes its child anew when hot reload asks the child to be replaced.
const owner = (childUrl: string) => `
import { actorState, PostMan } from "${mod}";
const state = actorState({ name: "hotOwner", child: null });
const make = async () => state.child = String(await PostMan.create("${childUrl}"));
new PostMan(state, {
  __INIT__: () => {},
  MAKE: make,
  CHILD: () => state.child,
  REPLACE: async () => {
    const old = state.child;
    await PostMan.shutdown(old);
    await make();
  },
});
`;
const replaceable = `
import { actorState, PostMan } from "${mod}";
import { VERSION } from "./helper.ts";
const state = actorState({ name: "hotChild", owner: null });
new PostMan(state, {
  __INIT__: () => {},
  OWNER: (id) => { state.owner = id; },
  VERSION: () => VERSION,
  __HOTREPLACE__: () => PostMan.PostMessage({ target: state.owner, type: "REPLACE", payload: null }),
});
`;

Deno.test("hot reload has an actor with __HOTREPLACE__ replaced by its owner", async () => {
  const dir = await Deno.makeTempDir({
    dir: new URL(".", import.meta.url).pathname,
    prefix: "hot-",
  });
  const helper = `${dir}/helper.ts`;
  await Deno.writeTextFile(helper, `export const VERSION = "v1";\n`);
  await Deno.writeTextFile(`${dir}/child.ts`, replaceable);
  await Deno.writeTextFile(`${dir}/owner.ts`, owner(`file://${dir}/child.ts`));

  PostalService.actors.clear();
  const postal = new PostalService();
  const lines: string[] = [];
  const call = (target: ActorId, type: string, payload: unknown = null) =>
    postal.PostMessage({ target, type, payload }, true) as Promise<unknown>;
  let hot: Awaited<ReturnType<PostalService["enableHotReload"]>> | null = null;
  try {
    const ownerId = await postal.add(`file://${dir}/owner.ts`);
    const first = await call(ownerId, "MAKE") as ActorId;
    await call(first, "OWNER", ownerId);
    hot = await postal.enableHotReload({
      log: (line) => lines.push(line),
      debounceMs: 50,
    });
    assert(await call(first, "VERSION") === "v1", "v1 first");

    await Deno.writeTextFile(helper, `export const VERSION = "v2";\n`);
    await until(
      () => lines.some((l) => l.includes(`replaced ${first}`)),
      `replacement: ${lines.join(" | ")}`,
    );
    let second = first;
    await until(() => {
      void call(ownerId, "CHILD").then((id) => second = id as ActorId);
      return second !== first;
    }, "the new child");
    assert(await call(second, "VERSION") === "v2", "the new child runs the new code");
  } finally {
    hot?.stop();
    await postal.shutdownAll({ bestEffort: true, timeoutMs: 2_000 });
    PostalService.actors.clear();
    await Deno.remove(dir, { recursive: true });
  }
});
