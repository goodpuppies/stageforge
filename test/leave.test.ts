import { PostalService } from "../src/lib/PostalService.ts";
import type { ActorId } from "../src/lib/types.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function eventually<T>(
  read: () => Promise<T>,
  ok: (value: T) => boolean,
  what: string,
  ms = 5_000,
): Promise<T> {
  const until = Date.now() + ms;
  let value = await read();
  while (!ok(value)) {
    if (Date.now() > until) throw new Error(`${what}: last ${JSON.stringify(value)}`);
    await sleep(25);
    value = await read();
  }
  return value;
}

const options = { sanitizeResources: false, sanitizeOps: false };

function ask<T>(postal: PostalService, target: ActorId, type: string, payload: unknown = null) {
  return postal.PostMessage({ target, type, payload } as never, true) as Promise<T>;
}

Deno.test({
  ...options,
  name: "a stopped actor is removed from the addressbooks that had it",
  async fn() {
    PostalService.actors.clear();
    const postal = new PostalService();
    const watcher = await postal.add("./actors/leavePeer.ts", import.meta.url);
    const leaver = await postal.add("./actors/leavePeer.ts", import.meta.url);
    const bystander = await postal.add("./actors/leavePeer.ts", import.meta.url);
    try {
      await ask(postal, watcher, "ADDCONTACT", leaver);
      await postal.shutdown(leaver);
      await eventually(
        () => ask<string[]>(postal, watcher, "REMOVED"),
        (removed) => removed.includes(leaver),
        "watcher hears that the leaver left",
      );
      const contacts = await ask<string[]>(postal, watcher, "CONTACTS");
      assert(!contacts.includes(leaver), "leaver should be out of the addressbook");
      const heard = await ask<string[]>(postal, watcher, "HEARD");
      assert(heard.includes(leaver), `onContactRemoved listeners hear it too: ${heard}`);
      // An actor that never knew the leaver gets no hook call.
      const other = await ask<string[]>(postal, bystander, "REMOVED");
      assert(!other.includes(leaver), `bystander should not react: ${other}`);
    } finally {
      await postal.shutdownAll({ bestEffort: true });
    }
  },
});

Deno.test({
  ...options,
  name: "the keepalive removes a contact that is not there and keeps one that answers",
  async fn() {
    PostalService.actors.clear();
    const postal = new PostalService();
    const watcher = await postal.add("./actors/leavePeer.ts", import.meta.url);
    const alive = await postal.add("./actors/leavePeer.ts", import.meta.url);
    const ghost = "leavePeer@not-here" as ActorId;
    try {
      await ask(postal, watcher, "ADDCONTACT", [alive, ghost]);
      await eventually(
        () => ask<string[]>(postal, watcher, "REMOVED"),
        (removed) => removed.includes(ghost),
        "keepalive removes the ghost",
      );
      // Several keepalive rounds later the live contact is still there.
      await sleep(600);
      const contacts = await ask<string[]>(postal, watcher, "CONTACTS");
      assert(contacts.includes(alive), `live contact should stay: ${contacts}`);
      assert(!contacts.includes(ghost), `ghost should be gone: ${contacts}`);
    } finally {
      await postal.shutdownAll({ bestEffort: true });
    }
  },
});

Deno.test({
  ...options,
  name: "a blocked local contact is kept unless pingLocal is on",
  async fn() {
    PostalService.actors.clear();
    const postal = new PostalService();
    const watcher = await postal.add("./actors/leavePeer.ts", import.meta.url);
    const busy = await postal.add("./actors/leavePeer.ts", import.meta.url);
    try {
      await ask(postal, watcher, "ADDCONTACT", busy);
      postal.PostMessage({ target: busy, type: "BLOCK", payload: 1_800 } as never);
      await sleep(1_600);
      let contacts = await ask<string[]>(postal, watcher, "CONTACTS");
      assert(contacts.includes(busy), `local contact is not pinged by default: ${contacts}`);

      await ask(postal, watcher, "PING_LOCAL", true);
      await sleep(300);
      postal.PostMessage({ target: busy, type: "BLOCK", payload: 1_800 } as never);
      contacts = await eventually(
        () => ask<string[]>(postal, watcher, "CONTACTS"),
        (c) => !c.includes(busy),
        "with pingLocal a blocked local contact misses the timeout",
      );
    } finally {
      await postal.shutdownAll({ bestEffort: true });
    }
  },
});

Deno.test({
  ...options,
  name: "owned actors stop with their creator, survive its reload, and others do not stop",
  async fn() {
    PostalService.actors.clear();
    const postal = new PostalService();
    const owner = await postal.add("./actors/leavePeer.ts", import.meta.url);
    try {
      const owned = await ask<ActorId>(postal, owner, "SPAWN", { owned: true });
      const free = await ask<ActorId>(postal, owner, "SPAWN", { owned: false });
      assert(PostalService.actors.get(owned)?.ownerActorId === owner, "owned child records its owner");
      assert(!PostalService.actors.get(free)?.ownerActorId, "free child has no owner");

      await postal.reload(owner);
      assert(PostalService.actors.has(owned), "owned child survives the owner's reload");

      await postal.shutdown(owner);
      assert(!PostalService.actors.has(owned), "owned child stops with its owner");
      assert(PostalService.actors.has(free), "free child keeps running");
    } finally {
      await postal.shutdownAll({ bestEffort: true });
    }
  },
});

Deno.test({
  ...options,
  name: "an actor that owns what it creates does not need to say so each time",
  async fn() {
    PostalService.actors.clear();
    const postal = new PostalService();
    const owner = await postal.add("./actors/leavePeer.ts", import.meta.url);
    try {
      await ask(postal, owner, "OWN_CREATED", true);
      const owned = await ask<ActorId>(postal, owner, "SPAWN", {});
      const optedOut = await ask<ActorId>(postal, owner, "SPAWN", { owned: false });
      await postal.shutdown(owner);
      assert(!PostalService.actors.has(owned), "child stops with its owner");
      assert(PostalService.actors.has(optedOut), "owned: false still wins");
    } finally {
      await postal.shutdownAll({ bestEffort: true });
    }
  },
});

Deno.test({
  ...options,
  name: "find looks up a local actor by name",
  async fn() {
    PostalService.actors.clear();
    const postal = new PostalService();
    const a = await postal.add("./actors/leavePeer.ts", import.meta.url);
    const b = await postal.add("./actors/leavePeer.ts", import.meta.url);
    try {
      const found = await ask<string | null>(postal, a, "FIND", "leavePeer");
      assert(found === b, `newest leavePeer is ${b}, got ${found}`);
      const none = await ask<string | null>(postal, a, "FIND", "leave");
      assert(none === null, `a name prefix is not a match: ${none}`);
    } finally {
      await postal.shutdownAll({ bestEffort: true });
    }
  },
});
