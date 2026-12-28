/** `sharedState` in real actors: `PostMan` finds it in the actor's state and keeps it over a replacement. */
import { deepStrictEqual as assertEquals } from "node:assert/strict";
import { PostalService } from "../src/lib/PostalService.ts";
import { hashActorSource, writeActorSource } from "../src/lib/ActorSource.ts";
import type { ActorId } from "../src/lib/types.ts";

const mod = new URL("../src/mod.ts", import.meta.url).href;

async function version(root: string, name: string, extra = ""): Promise<string> {
  const text = `
    import { type ActorId, actorState, PostMan, sharedState } from ${JSON.stringify(mod)};
    const shared = sharedState({ points: 0${extra} }, {
      actions: { add: (state, by: number) => ({ points: state.points + by }) },
    });
    const place = sharedState({ x: 0 });
    let own = "nothing";
    new PostMan(actorState({ name: "score", shared, place }), {
      START: ({ owner }: { owner: ActorId | null }) => { shared.start({ owner }); place.start({ owner }); return true; },
      ADD: (by: number) => { shared.do.add(by); place.set({ x: by }); return true; },
      KEEP: (text: string) => { own = text; return true; },
      READ: () => ({
        version: ${JSON.stringify(name)}, own, state: shared.get(), x: place.get().x,
        people: shared.people.length,
      }),
      __SNAPSHOT__: () => own,
      __RESTORE__: (kept: string) => { own = kept; },
    });`;
  const files = [{ path: "actor.ts", data: new TextEncoder().encode(text) }];
  const hash = await hashActorSource("actor.ts", files);
  return await writeActorSource({ entry: "actor.ts", hash, files }, root);
}

Deno.test("shared states of actors: found by name, followed, and kept over a replacement", async () => {
  const postal = new PostalService();
  const ask = <T>(target: ActorId, type: string, payload: unknown = null) =>
    postal.PostMessage({ target, type, payload }, true) as Promise<T>;
  type Read = { version: string; own: string; state: unknown; x: number; people: number };
  const until = async (target: ActorId, want: Partial<Read>) => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const read = await ask<Read>(target, "READ");
      const got = Object.fromEntries(
        Object.keys(want).map((key) => [key, read[key as keyof Read]]),
      );
      if (JSON.stringify(got) === JSON.stringify(want)) return;
      if (Date.now() > deadline) assertEquals(got, want);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const root = await Deno.makeTempDir({ prefix: "stageforge-shared-" });
  const one = await version(root, "one");
  const owner = await postal.add(one);
  const copy = await postal.add(one);
  try {
    await ask(owner, "START", { owner: null });
    await ask(copy, "START", { owner });
    await ask(owner, "ADD", 2);
    await until(copy, { state: { points: 2 }, x: 2, people: 2 });
    await ask(copy, "ADD", 3);
    await until(owner, { state: { points: 5 }, x: 3 });

    await ask(owner, "KEEP", "mine");
    const two = await version(root, "two", `, color: "pink"`);
    const replaced = postal.replace(owner, two);
    // Asked while the owner is being replaced.
    for (let i = 0; i < 10; i++) {
      await ask(copy, "ADD", 1);
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    await replaced;
    const state = { points: 15, color: "pink" };
    await until(owner, { version: "two", own: "mine", state, x: 1 });
    await postal.replace(copy, two);
    await until(copy, { version: "two", state, x: 1, people: 2 });
    await ask(copy, "ADD", 1);
    await until(owner, { state: { points: 16, color: "pink" } });
    await postal.shutdown(copy);
    await until(owner, { people: 1 });
  } finally {
    await postal.shutdown(owner).catch(() => {});
    await postal.shutdown(copy).catch(() => {});
    await Deno.remove(root, { recursive: true });
  }
});
