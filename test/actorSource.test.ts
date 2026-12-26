import { PostalService } from "../src/lib/PostalService.ts";
import {
  type ActorSource,
  hashActorSource,
  readActorSource,
  writeActorSource,
} from "../src/lib/ActorSource.ts";
import type { ActorId } from "../src/lib/types.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function rejects(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("expected a rejection");
}

const mod = new URL("../src/mod.ts", import.meta.url).href;
const encode = (text: string) => new TextEncoder().encode(text);

async function source(files: Record<string, string>): Promise<ActorSource> {
  const list = Object.entries(files).map(([path, text]) => ({ path, data: encode(text) }))
    .sort((a, b) => a.path < b.path ? -1 : 1);
  return { entry: "actor.ts", hash: await hashActorSource("actor.ts", list), files: list };
}

const counter = (extra = "", restore = "") => `
import { actorState, PostMan } from "${mod}";
import { VERSION } from "./lib/version.ts";
${extra}
const state = actorState({ name: "sourceCounter", count: 0 });
new PostMan(state, {
  __INIT__: () => {},
  BUMP: () => ({ version: VERSION, count: ++state.count }),
  __SNAPSHOT__: () => ({ count: state.count }),
  __RESTORE__: (snap: { count: number }) => { ${restore} state.count = snap.count; return true; },
});
`;

Deno.test("an actor runs from source and is replaced under its id, or rolled back", async () => {
  const root = await Deno.makeTempDir({ prefix: "actor-source-" });
  PostalService.actors.clear();
  const errors = PostalService.onActorWorkerError;
  PostalService.onActorWorkerError = (event) => event.preventDefault();
  const postal = new PostalService();
  postal.actorSourceRoot = root;
  const bump = (id: ActorId) =>
    postal.PostMessage({ target: id, type: "BUMP", payload: null }, true) as Promise<
      { version: string; count: number }
    >;
  try {
    const v1 = await source({
      "actor.ts": counter(),
      "lib/version.ts": `export const VERSION = "v1";`,
    });
    const id = await postal.add(await writeActorSource(v1, root));
    assert((await bump(id)).version === "v1", "the source runs");

    // A structural change: a new file, imported at the top.
    await postal.replace(
      id,
      await source({
        "actor.ts": counter(`import "./more.ts";`),
        "lib/version.ts": `export const VERSION = "v2";`,
        "more.ts": `globalThis.more = true;`,
      }),
    );
    const after = await bump(id);
    assert(after.version === "v2" && after.count === 2, `state kept: ${JSON.stringify(after)}`);

    for (
      const [what, files] of Object.entries({
        "does not load": { "actor.ts": `import "./missing.ts";` },
        "does not restore": {
          "actor.ts": counter("", `throw new Error("bad restore");`),
          "lib/version.ts": `export const VERSION = "v3";`,
        },
      })
    ) {
      const broken = await source(files as Record<string, string>);
      const message = await rejects(() => postal.replace(id, broken));
      assert(/previous version/.test(message), `${what}: ${message}`);
      assert((await bump(id)).version === "v2", `${what}: the old version runs`);
    }
    assert((await bump(id)).count === 5, "state kept through rollbacks");
    await postal.shutdown(id);
  } finally {
    PostalService.onActorWorkerError = errors;
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a source is read without tests, and cannot leave its folder or lie about its hash", async () => {
  const dir = await Deno.makeTempDir({ prefix: "actor source " });
  try {
    await Deno.mkdir(`${dir}/in/lib`, { recursive: true });
    await Deno.writeTextFile(`${dir}/in/actor.ts`, "export {};");
    await Deno.writeTextFile(`${dir}/in/actor.test.ts`, "");
    await Deno.writeTextFile(`${dir}/in/.secret`, "");
    await Deno.writeFile(`${dir}/in/lib/model.bin`, new Uint8Array([1, 2, 3]));
    const read = await readActorSource(`${dir}/in`, "actor.ts");
    assert(
      read.files.map((file) => file.path).join() === "actor.ts,lib/model.bin",
      read.files.map((file) => file.path).join(),
    );
    const out = await writeActorSource(read, `${dir}/out`);
    assert((await Deno.readTextFile(new URL(out))) === "export {};", "written as read");
    assert((await writeActorSource(read, `${dir}/out`)) === out, "same version, same place");

    for (const path of ["../x.ts", "/x.ts", "a/../../x.ts", "c:/x.ts", "a\\x.ts", "a//x.ts"]) {
      const files = [{ path: "actor.ts", data: encode("") }, { path, data: encode("") }];
      const hash = await hashActorSource("actor.ts", files);
      const message = await rejects(() =>
        writeActorSource({ entry: "actor.ts", hash, files }, `${dir}/out`)
      );
      assert(/refusing/.test(message), `${path}: ${message}`);
    }
    const message = await rejects(() =>
      writeActorSource({ ...read, files: [{ path: "actor.ts", data: encode("evil") }] }, dir)
    );
    assert(/hash/.test(message), message);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
