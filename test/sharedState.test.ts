/** `SharedState` without actors, over a network that loses, repeats and delays, in simulated time. */
import { deepStrictEqual as assertEquals, ok as assert } from "node:assert/strict";
import {
  type SharedMessage,
  type SharedPerson,
  sharedState,
  type SharedStateOptions,
} from "../src/lib/SharedState.ts";
import type { ActorId } from "../src/lib/types.ts";

type Network = { lost: number; twice: number; delay: [number, number] };
const GOOD: Network = { lost: 0, twice: 0, delay: [5, 5] };
const BAD: Network = { lost: 0.33, twice: 0.15, delay: [1, 400] };

/** Small seeded generator, so that a failing run can be repeated. */
function random(seed: number) {
  let a = seed * 0x9e3779b1 | 0;
  return () => {
    a = a + 0x6d2b79f5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

class World {
  time = 1_000_000;
  network: Network;
  readonly rng: () => number;
  sent = 0;
  readonly warnings: string[] = [];
  private queue: { at: number; order: number; run: () => void }[] = [];
  private order = 0;
  readonly nodes = new Map<ActorId, Node>();
  constructor(network: Network = GOOD, seed = 1) {
    this.network = network;
    this.rng = random(seed);
  }
  later(ms: number, run: () => void) {
    const entry = { at: this.time + ms, order: this.order++, run };
    this.queue.push(entry);
    return () => void (this.queue = this.queue.filter((other) => other !== entry));
  }
  run(ms: number) {
    const end = this.time + ms;
    for (;;) {
      this.queue.sort((a, b) => a.at - b.at || a.order - b.order);
      const next = this.queue[0];
      if (!next || next.at > end) break;
      this.queue.shift();
      this.time = Math.max(this.time, next.at);
      next.run();
    }
    this.time = end;
  }
  post(from: ActorId, to: ActorId, message: SharedMessage) {
    this.sent++;
    const { lost, twice, delay: [least, most] } = this.network;
    if (this.rng() < lost) return;
    for (let i = this.rng() < twice ? 2 : 1; i > 0; i--) {
      const text = JSON.stringify(message);
      this.later(
        least + this.rng() * (most - least),
        () => this.nodes.get(to)?.shared?.receive(from, JSON.parse(text)),
      );
    }
  }
}

type Score = {
  points: number;
  color: string;
  locked: boolean;
  spot: number;
  last: Record<string, number>;
};
const START: Score = { points: 0, color: "pink", locked: false, spot: 0, last: {} };

function make(events: (what: string, who: SharedPerson) => void) {
  return sharedState(START, {
    actions: {
      add: (state, by: number, who) => ({
        points: state.points + by,
        last: { ...state.last, [who.id]: (state.last[who.id] ?? 0) + 1 },
      }),
      reset: () => ({ points: 0 }),
    },
    events: { pet: ({ at }: { at: number }, who) => events(`pet ${at}`, who) },
    allow: ({ keys }, who) => who.owner || !keys.includes("locked"),
  });
}

class Node {
  shared: ReturnType<typeof make> | null = null;
  readonly heard: string[] = [];
  constructor(readonly world: World, readonly id: ActorId, readonly skew = 0) {
    world.nodes.set(id, this);
    this.shared = this.load();
  }
  private load() {
    const { world, id, skew } = this;
    const shared = make((what, who) => this.heard.push(`${who.id} ${what}`));
    shared.attach("shared", {
      id: () => id,
      post: (to, message) => world.post(id, to, message),
      now: () => world.time + skew,
      later: (ms, run) => world.later(ms, run),
      warn: (text) => world.warnings.push(`${id} ${text}`),
    });
    return shared;
  }
  get is() {
    return this.shared!;
  }
  /** As `PostalService.swap`: snapshot, stop, nobody there for a while, the next version. */
  reload(gapMs: number) {
    const old = this.shared!;
    const kept = JSON.parse(JSON.stringify(old.snapshot()));
    this.world.later(gapMs / 2, () => {
      old.stop();
      this.shared = null;
    });
    this.world.later(gapMs, () => {
      this.shared = this.load();
      this.shared.restore(kept);
    });
  }
}

function party(world: World, copies: number, skew = 0) {
  const owner = new Node(world, "owner@1" as ActorId);
  owner.is.start({ owner: null, name: "Ann" });
  const others = Array.from({ length: copies }, (_, i) => {
    const node = new Node(world, `copy@${i}` as ActorId, skew * (i + 1));
    node.is.start({ owner: owner.id, name: `Friend ${i}` });
    return node;
  });
  return { owner, others, all: [owner, ...others] };
}

Deno.test("a change shows at once here, and soon for everyone", () => {
  const world = new World();
  const { owner, others: [a, b], all } = party(world, 2);
  assert(!a!.is.ready);
  world.run(100);
  assert(a!.is.ready && a!.is.connected);
  a!.is.set({ color: "gold" });
  assertEquals(a!.is.get().color, "gold");
  assertEquals(owner.is.get().color, "pink");
  world.run(100);
  for (const { is } of all) assertEquals(is.get().color, "gold");
  owner.is.do.add(2);
  b!.is.do.add(3);
  world.run(100);
  for (const { is } of all) assertEquals(is.get().points, 5);
  assertEquals(b!.is.people.map(({ name, owner, me }) => [name, owner, me]), [
    ["Ann", true, false],
    ["Friend 0", false, false],
    ["Friend 1", false, true],
  ]);
});

Deno.test("someone who joins late has everything, and nothing changes for nothing", () => {
  const world = new World();
  const { owner } = party(world, 0);
  owner.is.set({ color: "blue" });
  owner.is.do.add(7);
  world.run(60_000);
  const late = new Node(world, "late@1" as ActorId);
  let ready = false;
  void late.is.whenReady().then(() => ready = true);
  late.is.start({ owner: owner.id, name: "Late" });
  world.run(50);
  assertEquals(late.is.get(), owner.is.get());
  world.run(1000);
  const before = late.is.get();
  const sent = world.sent;
  world.run(30_000);
  assertEquals(late.is.get(), before);
  assert(late.is.get() === before, "the same object");
  assert(world.sent - sent <= 22, `${world.sent - sent} messages in 30 s`);
  return Promise.resolve().then(() => assert(ready));
});

Deno.test("what is not allowed changes nothing, whoever asks and however", () => {
  const world = new World();
  const { owner, others: [a] } = party(world, 1);
  world.run(100);
  a!.is.set({ locked: true });
  assertEquals(a!.is.get().locked, false);
  // A copy without the rule asks anyway.
  const { options } = a!.is as unknown as { options: SharedStateOptions<Score> };
  options.allow = () => true;
  a!.is.set({ locked: true });
  a!.is.live({ locked: true });
  a!.is.do.add(1);
  assertEquals(a!.is.get().locked, true);
  world.run(2000);
  assertEquals(owner.is.get().locked, false);
  assertEquals(a!.is.get().locked, false, "it goes away by itself");
  assertEquals(owner.is.get().points, 1, "what came after it counts");
  assert(world.warnings.some((text) => /refused: not allowed: locked/.test(text)));
  owner.is.set({ locked: true });
  world.run(100);
  assertEquals(a!.is.get().locked, true);
  a!.is.set({ colour: "x" } as never);
  a!.is.set({ color: "x".repeat(70_000) });
  world.run(100);
  assertEquals(owner.is.get().color, "pink");
});

Deno.test("many sets are one change, and an action between them keeps its place", () => {
  const world = new World();
  const { owner, others: [a] } = party(world, 1);
  world.run(1000);
  const sent = world.sent;
  for (let i = 0; i < 90; i++) {
    a!.is.set({ spot: i });
    world.run(1000 / 90);
  }
  assert(world.sent - sent < 90, `${world.sent - sent} messages for a second of dragging`);
  a!.is.set({ points: 10 });
  a!.is.do.add(5);
  a!.is.set({ points: 100 });
  a!.is.do.add(1);
  world.run(1000);
  assertEquals(owner.is.get().spot, 89);
  assertEquals(owner.is.get().points, 101);
});

Deno.test("live: seen while it moves, a change once it stops, also when who moved it is gone", () => {
  const world = new World();
  const { owner, others: [a, b] } = party(world, 2);
  world.run(100);
  a!.is.live({ spot: 1 });
  world.run(15);
  assertEquals([owner.is.get().spot, b!.is.get().spot], [1, 1]);
  // The last one is lost, and nothing follows.
  world.network = { ...GOOD, lost: 1 };
  a!.is.live({ spot: 2 });
  world.run(20);
  world.network = GOOD;
  world.run(1000);
  assertEquals([owner.is.get().spot, a!.is.get().spot, b!.is.get().spot], [2, 2, 2]);
  owner.is.live({ spot: 3 });
  world.run(20);
  assertEquals([a!.is.get().spot, b!.is.get().spot], [3, 3], "a does not hold on to its own");
  assertEquals(a!.is.live({ spot: 9 }), false, "the owner is moving it");
  world.run(400);
  // It gets to the owner only, from someone who then vanishes.
  a!.is.live({ spot: 4 });
  world.nodes.delete(a!.id);
  world.run(6);
  world.network = { ...GOOD, lost: 1 };
  world.run(5);
  world.network = GOOD;
  world.run(1500);
  assertEquals([owner.is.get().spot, b!.is.get().spot], [4, 4]);
});

Deno.test("a live value stays where it was shown while others keep theirs moving", () => {
  const world = new World();
  const { others: [a, b], all } = party(world, 2);
  world.run(100);
  a!.is.live({ spot: 7 });
  for (let i = 0; i < 60; i++) {
    b!.is.live({ color: `${i}` });
    world.run(50);
    assertEquals(all.map(({ is }) => is.get().spot), [7, 7, 7], `after ${i * 50} ms`);
  }
});

Deno.test("an action does not wait for the next turn to send", () => {
  const world = new World();
  const { others: [a, b] } = party(world, 2);
  world.run(1000);
  for (let i = 1; i <= 5; i++) {
    a!.is.do.add(1);
    world.run(11);
    assertEquals(b!.is.get().points, i);
  }
});

Deno.test("one holds a field: whatever others do to it is refused, and they know who has it", async () => {
  const world = new World();
  const { owner, others: [a, b], all } = party(world, 2);
  world.run(100);
  const got = a!.is.hold("spot");
  world.run(20);
  assertEquals(await got, { ok: true });
  for (const { is } of all) assertEquals(is.holder("spot")?.name, "Friend 0");
  assertEquals([a!.is.holder("spot")!.me, b!.is.holder("spot")!.me], [true, false]);
  assertEquals(b!.is.holder("color"), null);
  assert(b!.is.holder("spot") === b!.is.holder("spot"), "the same object");
  for (const { is } of [owner, b!]) {
    assertEquals(is.set({ spot: 5 }), false);
    assertEquals(is.live({ spot: 5 }), false);
    const refused = await is.hold("color", "spot");
    assert(!refused.ok && refused.holder?.name === "Friend 0");
    assertEquals(is.holder("color"), null, "all or none");
    is.release("spot");
    is.release({ spot: 6 });
    assertEquals(is.set({ color: "blue" }), true, "the rest is free");
  }
  world.run(100);
  for (const { is } of all) assertEquals([is.get().spot, is.get().color], [0, "blue"]);
  assertEquals(world.warnings, [], "it is no mistake to try");

  assert(a!.is.live({ spot: 1 }));
  assert(a!.is.set({ spot: 2 }));
  world.run(30_000);
  assertEquals(b!.is.holder("spot")?.name, "Friend 0", "for as long as they like");
  a!.is.release({ spot: 3 });
  world.run(20);
  for (const { is } of all) assertEquals([is.get().spot, is.holder("spot")], [3, null]);
  assert(b!.is.set({ spot: 4 }));
  world.run(100);
  assertEquals(owner.is.get().spot, 4);
});

Deno.test("two who take it at once: one has it, and the other hears who", async () => {
  const world = new World();
  const { owner, others: [a, b] } = party(world, 2);
  world.run(100);
  const both = [a!.is.hold("spot"), b!.is.hold("spot")];
  b!.is.live({ spot: 8 });
  assertEquals(b!.is.get().spot, 8, "it does not know better yet");
  world.run(50);
  const [one, two] = await Promise.all(both);
  assertEquals(one, { ok: true });
  assert(!two!.ok && two!.holder?.name === "Friend 0");
  assertEquals([owner.is.get().spot, b!.is.get().spot], [0, 0]);
  // Let go before the answer: nobody has it.
  a!.is.release("spot");
  world.run(100);
  const late = b!.is.hold("spot");
  b!.is.release("spot");
  world.run(100);
  await late;
  assertEquals([owner.is.holder("spot"), b!.is.holder("spot")], [null, null]);
});

Deno.test("who moves something has it until it stops, and an action that touches it waits", () => {
  const world = new World();
  const { owner, others: [a, b], all } = party(world, 2);
  world.run(100);
  a!.is.live({ points: 1 });
  world.run(20);
  for (const { is } of all) assertEquals(is.holder("points")?.name, "Friend 0");
  assertEquals(b!.is.do.reset(), false);
  assertEquals(owner.is.do.add(1), false);
  world.run(400);
  for (const { is } of all) assertEquals([is.holder("points"), is.get().points], [null, 1]);
  a!.is.live({ points: 2 });
  a!.is.set({ points: 3 });
  world.run(100);
  assertEquals(b!.is.holder("points"), null, "a set puts it down at once");
  assert(b!.is.do.add(4));
  owner.is.live({ spot: 1 });
  world.run(20);
  assertEquals(b!.is.holder("spot")?.owner, true);
  world.run(400);
  for (const { is } of all) assertEquals([is.holder("spot"), is.get().points], [null, 7]);
});

Deno.test("who is gone, or is replaced, holds nothing; the owner's reload changes nothing", async () => {
  const world = new World();
  const { owner, others: [a, b] } = party(world, 2);
  world.run(100);
  const hold = async (node: Node) => {
    const got = node.is.hold("spot");
    world.run(20);
    assert((await got).ok);
  };
  const who = () => b!.is.holder("spot")?.name ?? null;
  await hold(a!);
  owner.reload(900);
  world.run(1000);
  assertEquals(who(), "Friend 0");
  world.run(3000);
  assertEquals(who(), "Friend 0");
  a!.is.live({ spot: 5 });
  a!.reload(300);
  world.run(600);
  assertEquals([who(), b!.is.get().spot], [null, 5]);
  await hold(a!);
  a!.is.stop();
  world.run(20);
  assertEquals(who(), null);
  a!.is.start({ owner: owner.id, name: "Friend 0" });
  world.run(100);
  await hold(a!);
  a!.is.snapshot(); // It does nothing more.
  a!.shared = null;
  world.run(1000);
  assertEquals(who(), "Friend 0");
  world.run(700);
  assertEquals(who(), null);
  await hold(owner);
  owner.reload(300);
  world.run(1000);
  assertEquals(who(), null);
});

Deno.test("allow decides who may hold what", async () => {
  const world = new World();
  const { others: [a] } = party(world, 1);
  world.run(100);
  assertEquals(await a!.is.hold("locked"), { ok: false, holder: null });
});

Deno.test("a live update that arrives after the change that ended it does not undo it", () => {
  const world = new World();
  const { owner, others: [a, b] } = party(world, 2);
  world.run(100);
  world.network = { ...GOOD, delay: [200, 200] };
  a!.is.live({ spot: 5 });
  world.network = GOOD;
  a!.is.set({ spot: 9 });
  world.run(2000);
  assertEquals([owner.is.get().spot, a!.is.get().spot, b!.is.get().spot], [9, 9, 9]);
});

Deno.test("events run once for everyone, and not for who joins later", () => {
  const world = new World();
  const { owner, others: [a, b] } = party(world, 2);
  world.run(100);
  a!.is.send.pet({ at: 3 });
  assertEquals(a!.heard, ["copy@0 pet 3"]);
  owner.is.send.pet({ at: 4 });
  world.run(100);
  const all = ["copy@0 pet 3", "owner@1 pet 4"];
  for (const { heard } of [owner, a!, b!]) assertEquals([...heard].sort(), all);
  const late = new Node(world, "late@1" as ActorId);
  late.is.start({ owner: owner.id });
  world.run(100);
  assertEquals(late.heard, []);
});

Deno.test("the clock is the owner's, however wrong one's own is", () => {
  const world = new World({ ...GOOD, delay: [5, 60] }, 4);
  const { owner, others } = party(world, 2, 86_400_000);
  world.run(20_000);
  for (const { is } of others) {
    assert(Math.abs(is.now() - owner.is.now()) < 30, `${is.now() - owner.is.now()} ms off`);
  }
});

Deno.test("who is silent is gone, and comes back; who leaves is gone at once", () => {
  const world = new World();
  const { owner, others: [a, b] } = party(world, 2);
  world.run(5000);
  const names = () => owner.is.people.map(({ name }) => name);
  a!.is.stop();
  world.run(20);
  assertEquals(names(), ["Ann", "Friend 1"]);
  const kept = b!.shared;
  b!.shared = null;
  world.network = { ...GOOD, lost: 1 };
  world.run(11_000);
  assertEquals(names(), ["Ann"]);
  assertEquals(kept!.connected, false);
  kept!.set({ color: "red" });
  b!.shared = kept;
  world.network = GOOD;
  world.run(3000);
  assertEquals(names(), ["Ann", "Friend 1"]);
  assert(kept!.connected);
  assertEquals(owner.is.get().color, "red", "its change waited");
});

Deno.test("settled answers once the owner has, also when it says no", async () => {
  const world = new World(BAD, 3);
  const { others: [a] } = party(world, 1);
  world.run(5000);
  let settled = false;
  a!.is.do.add(1);
  const done = a!.is.settled().then(() => settled = true);
  await Promise.resolve();
  assert(!settled);
  world.run(20_000);
  await done;
  assertEquals(a!.is.get().points, 1);
});

Deno.test("an owner that begins anew is followed, and what was asked meanwhile is not lost", () => {
  const world = new World();
  const { owner, others: [a] } = party(world, 1);
  owner.is.do.add(50);
  world.run(1000);
  assertEquals(a!.is.get().points, 50);
  // So its next change is not its first.
  a!.is.do.add(1);
  a!.is.do.add(1);
  world.run(1000);
  owner.is.stop();
  owner.shared = null;
  world.run(1000);
  assert(!a!.is.connected);
  a!.is.do.add(1);
  const next = new Node(world, owner.id);
  next.is.start({ owner: null });
  world.run(3000);
  assertEquals([next.is.get().points, a!.is.get().points], [1, 1]);
});

Deno.test("a change made after a reload is not added to one that was sent before it", () => {
  const world = new World();
  const { owner, others: [a] } = party(world, 1);
  world.run(1000);
  a!.is.set({ color: "gold" });
  // It arrives, and the answer does not.
  world.run(6);
  assertEquals(owner.is.get().color, "gold");
  a!.reload(100);
  world.run(101);
  a!.is.set({ spot: 8 });
  world.run(1000);
  assertEquals([owner.is.get().color, owner.is.get().spot], ["gold", 8]);
});

Deno.test("the next version of the code keeps the fields it knows", () => {
  const port = (world: World) => ({
    id: () => "x@1" as ActorId,
    post: () => {},
    now: () => world.time,
    later: (ms: number, run: () => void) => world.later(ms, run),
    warn: () => {},
  });
  const world = new World();
  const one = sharedState({ kept: 1, gone: 2 });
  one.attach("shared", port(world));
  one.start({ owner: null });
  one.set({ kept: 5 });
  const kept = one.snapshot()!;
  const two = sharedState({ kept: 1, added: "new" });
  two.attach("shared", port(world));
  two.restore(kept);
  assertEquals(two.get(), { kept: 5, added: "new" });
});

/**
 * Everyone changes things at random, a third of all messages is lost, and anyone may be replaced at any
 * moment. In the end all have the same, and each action has counted exactly once.
 */
function storm(seed: number) {
  const world = new World(BAD, seed);
  const { owner, others, all } = party(world, 3, 12_345);
  const asked = new Map<ActorId, number>();
  let points = 0;
  for (let step = 0; step < 400; step++) {
    world.run(world.rng() * 120);
    const node = all[Math.floor(world.rng() * all.length)]!;
    // Nobody is there while it is replaced.
    if (!node.shared || (node.shared as unknown as { away?: boolean }).away) continue;
    const what = world.rng();
    if (what < 0.5) {
      const by = 1 + Math.floor(world.rng() * 9);
      points += by;
      asked.set(node.id, (asked.get(node.id) ?? 0) + 1);
      node.is.do.add(by);
    } else if (what < 0.7) node.is.set({ color: `${seed}-${step}` });
    else if (what < 0.85) node.is.live({ spot: step });
    else if (what < 0.9) void node.is.hold("spot", "color");
    else if (what < 0.95) node.is.release(world.rng() < 0.5 ? "spot" : { spot: step, color: "x" });
    else {
      (node.shared as unknown as { away: boolean }).away = true;
      node.reload(100 + world.rng() * 3000);
    }
  }
  world.run(5000);
  for (const { is } of all) is.release(["spot", "color"]);
  world.run(60_000);
  // On such a network someone can seem gone for a moment, also in this one.
  world.network = GOOD;
  world.run(5000);
  const state = owner.is.get();
  const where = `seed ${seed}`;
  assertEquals(state.points, points, where);
  assertEquals(state.last, Object.fromEntries(asked), where);
  for (const { is } of all) assertEquals([is.holder("spot"), is.holder("color")], [null, null], where);
  for (const { is } of others) {
    assertEquals(is.get(), state, where);
    assertEquals(is.people.map(({ id }) => id), owner.is.people.map(({ id }) => id), where);
  }
  assertEquals(owner.is.people.length, 4, where);
}

Deno.test("a bad network and hot reloads, many times over", () => {
  const runs = Number(Deno.env.get("SHARED_STATE_RUNS") ?? 150);
  const first = Number(Deno.env.get("SHARED_STATE_SEED") ?? 1);
  for (let seed = first; seed < first + runs; seed++) storm(seed);
});
