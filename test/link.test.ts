import { PostalService } from "../src/lib/PostalService.ts";
import { carrierFromWebSocket, type PeerLink } from "../src/lib/Link.ts";
import type { ActorId } from "../src/lib/types.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function timeout<T>(promise: Promise<T>, milliseconds = 15_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Timed out after ${milliseconds}ms`)),
        milliseconds,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Start a child hub and link to it over a bootstrap WebSocket served here. */
async function withChildHub(
  options: { bootstrapDelayMs?: number },
  run: (
    postal: PostalService,
    link: PeerLink,
    child: { actor: ActorId; hub: ActorId },
    bootstrap: { closed: () => boolean },
  ) => Promise<void>,
) {
  PostalService.actors.clear();
  const postal = new PostalService();
  let childInfo!: (info: { actor: ActorId; hub: ActorId }) => void;
  const ready = new Promise<{ actor: ActorId; hub: ActorId }>((resolve) =>
    childInfo = resolve
  );
  (postal.functions as Record<string, (p: unknown) => unknown>).CHILDREADY = (
    payload,
  ) => childInfo(payload as { actor: ActorId; hub: ActorId });
  let linkPromise!: Promise<PeerLink>;
  let socketClosed = false;
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen: () => {} },
    (request) => {
      const { socket, response } = Deno.upgradeWebSocket(request);
      socket.addEventListener("close", () => socketClosed = true);
      linkPromise = postal.link(carrierFromWebSocket(socket));
      return response;
    },
  );
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "-A",
      new URL("./linkChild.ts", import.meta.url).href,
      `ws://127.0.0.1:${server.addr.port}/`,
      String(options.bootstrapDelayMs ?? 0),
    ],
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  try {
    const info = await timeout(ready, 30_000);
    const link = await linkPromise;
    link.attach(info.actor);
    await run(postal, link, info, { closed: () => socketClosed });
  } finally {
    for (const link of postal.links()) link.close("test done");
    try {
      child.kill();
    } catch {
      // Already exited.
    }
    await child.output();
    await server.shutdown();
    PostalService.actors.clear();
  }
}

Deno.test("hubs link over a carrier and route actor messages and replies both ways", async () => {
  await withChildHub({}, async (postal, link, child) => {
    assert(link.remoteHub === child.hub, "remote hub id from hello");
    const local = await postal.add(
      "./actors/transportPeer.ts",
      import.meta.url,
    );
    for (let i = 0; i < 5; i++) {
      postal.PostMessage({ target: child.actor, type: "SEQ", payload: i });
    }
    const seqs = await timeout(
      postal.PostMessage(
        { target: child.actor, type: "SEQS", payload: null },
        true,
      ),
    ) as number[];
    assert(
      JSON.stringify(seqs) === "[0,1,2,3,4]",
      `hub → remote actor: ${seqs}`,
    );
    // A local actor reaches the remote actor, and the remote actor's reply finds its way back.
    const viaActor = await timeout(
      postal.PostMessage({
        target: local,
        type: "ASKSEQS",
        payload: { peer: child.actor },
      }, true),
    ) as number[];
    assert(viaActor.length === 5, `actor → remote actor → reply: ${viaActor}`);
    // Actors on two hubs negotiate their own transport over the link.
    const trip = await timeout(
      postal.PostMessage({
        target: local,
        type: "ROUNDTRIP",
        payload: { peer: child.actor, messages: ["over", { the: "link" }] },
      }, true),
    ) as { kind: string; echoes: unknown[] };
    assert(trip.kind === "websocket", `kind ${trip.kind}`);
    assert(JSON.stringify(trip.echoes) === '["over",{"the":"link"}]', "echoes");
  });
});

Deno.test("a link upgrade under load loses and reorders nothing, and retires the old carrier", async () => {
  // The child receives the bootstrap carrier 2 ms per frame late, so frames on the new carrier
  // overtake the switch marker and must be held.
  await withChildHub(
    { bootstrapDelayMs: 2 },
    async (postal, link, child, bootstrap) => {
      let sent = 0;
      let upgraded = false;
      let sentBeforeSwitch = 0;
      // Keep sending throughout the upgrade and for a while after it.
      const pump = (async () => {
        let after = 0;
        // About one message per millisecond, slower than the delayed carrier drains.
        while (after < 200) {
          postal.PostMessage({
            target: child.actor,
            type: "SEQ",
            payload: sent++,
          });
          if (upgraded) after++;
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
      })();
      await new Promise((resolve) => setTimeout(resolve, 10));
      await timeout(link.upgrade({ kinds: ["websocket"] }));
      sentBeforeSwitch = sent;
      upgraded = true;
      await pump;
      assert(link.epoch === 1, `epoch ${link.epoch}`);
      assert(
        sentBeforeSwitch > 0 && sent > sentBeforeSwitch,
        "traffic on both carriers",
      );
      const seqs = await timeout(
        postal.PostMessage(
          { target: child.actor, type: "SEQS", payload: null },
          true,
        ),
      ) as number[];
      assert(seqs.length === sent, `received ${seqs.length} of ${sent}`);
      for (let i = 0; i < sent; i++) {
        assert(
          seqs[i] === i,
          `out of order at ${i}: ${seqs.slice(Math.max(0, i - 3), i + 3)}`,
        );
      }
      const stats = await timeout(
        postal.transportEndpoint().post(child.hub, "LINKSTATS", null),
      ) as { epoch: number; heldFrames: number };
      console.log(
        `sent ${sent} (${sentBeforeSwitch} before the switch); child held ${stats.heldFrames}`,
      );
      assert(stats.epoch === 1, `child epoch ${stats.epoch}`);
      assert(stats.heldFrames > 0, "the hold path ran");
      for (let i = 0; i < 50 && !bootstrap.closed(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert(bootstrap.closed(), "bootstrap carrier closed after the switch");
    },
  );
});

Deno.test("an upgrade asked for by the follower hub is run by the leader", async () => {
  await withChildHub({}, async (postal, link, child) => {
    // The leader is the smaller hub id; ask from the other side.
    if (postal.id > child.hub) {
      await timeout(link.upgrade({ kinds: ["websocket"] }));
    } else {await timeout(
        postal.transportEndpoint().post(child.hub, "DOUPGRADE", null),
      );}
    assert(link.epoch === 1, `epoch ${link.epoch}`);
    const seqs = await timeout(
      postal.PostMessage(
        { target: child.actor, type: "SEQS", payload: null },
        true,
      ),
    ) as number[];
    assert(Array.isArray(seqs), "link works after the upgrade");
  });
});

Deno.test("closing the link detaches its routes", async () => {
  await withChildHub({}, async (postal, link, child) => {
    assert(PostalService.actors.has(child.actor), "route attached");
    link.close("bye");
    assert(!PostalService.actors.has(child.actor), "route detached");
    assert(!PostalService.actors.has(child.hub), "hub route detached");
    assert(postal.links().length === 0, "link forgotten");
  });
});
