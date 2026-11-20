import { PostalService } from "../src/lib/PostalService.ts";
import type { ActorId } from "../src/lib/types.ts";
import { testWebSocketCarrier } from "./topicCarrier.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function eventually<T>(
  read: () => Promise<T>,
  ok: (value: T) => boolean,
  what: string,
  ms = 10_000,
): Promise<T> {
  const until = Date.now() + ms;
  let value = await read();
  while (!ok(value)) {
    if (Date.now() > until) {
      throw new Error(`${what}: last ${JSON.stringify(value)}`);
    }
    await sleep(50);
    value = await read();
  }
  return value;
}

/** The topic server's behaviour: every text frame to every client (after dropping `drop`). */
function startRelay(drop = 0) {
  const clients = new Set<WebSocket>();
  const server = Deno.serve({
    hostname: "127.0.0.1",
    port: 0,
    onListen: () => {},
  }, (req) => {
    const { socket, response } = Deno.upgradeWebSocket(req);
    socket.onopen = () => clients.add(socket);
    socket.onclose = () => clients.delete(socket);
    socket.onmessage = (event) => {
      if (drop > 0) {
        drop--;
        return;
      }
      for (const client of clients) {
        if (client.readyState === WebSocket.OPEN) client.send(event.data);
      }
    };
    return response;
  });
  return { url: `ws://127.0.0.1:${server.addr.port}/`, server, clients };
}

function resetHub() {
  PostalService.actors.clear();
  // Topic membership is static, like the actor table; earlier tests' members must not leak in.
  (PostalService as unknown as { topicRegistry: Map<unknown, unknown> })
    .topicRegistry.clear();
}

async function scenario(childFirst: boolean, dropped = 0) {
  resetHub();
  const relay = startRelay(dropped);
  const reannounceMs = dropped ? 300 : 60_000;
  const postal = new PostalService();
  postal.registerRemoteCarrier(testWebSocketCarrier());
  postal.initSignalingClient(relay.url, { reannounceMs });
  const local = await postal.add("./actors/topicPeer.ts", import.meta.url);
  const call = <T>(target: ActorId, type: string, payload: unknown = null) =>
    postal.PostMessage({ target, type, payload }, true) as Promise<T>;
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "-A",
      new URL("./topicChild.ts", import.meta.url).href,
      relay.url,
      String(reannounceMs),
    ],
    stdout: "piped",
    stderr: "inherit",
  }).spawn();
  try {
    if (childFirst) {
      // Let the child join before we do: it hears our join and dials us with its record.
      const reader = child.stdout.getReader();
      let text = "";
      while (!text.includes("CHILD_ACTOR")) {
        const { value, done } = await reader.read();
        if (done) throw new Error("child exited");
        text += new TextDecoder().decode(value);
      }
      reader.releaseLock();
      await sleep(200);
    }
    await call(local, "JOIN", "t");
    const contacts = await eventually(
      () => call<ActorId[]>(local, "CONTACTS"),
      (c) => c.length === 1,
      "local actor learns the remote member",
    );
    const remote = contacts[0];
    assert(remote.startsWith("topic-peer@"), remote);
    const connections = postal.remoteConnections().length;
    assert(connections === 1, `connections: ${connections}`);
    // The route works both ways: the remote actor answers, and it knows us too.
    assert(
      await call(local, "ASK", remote) === remote,
      "remote answers over the connection",
    );
    const theirs = await eventually(
      () => call<ActorId[]>(local, "TELL", { target: remote, type: "CONTACTS", payload: null }),
      (c) => c.includes(local),
      "remote member learns the local one",
    );
    assert(theirs.length === 1, JSON.stringify(theirs));
    // Bytes survive the connection's JSON encoding.
    const bytes = await call<Uint8Array>(local, "TELL", {
      target: remote,
      type: "ECHO",
      payload: new Uint8Array([0, 1, 254, 255]),
    });
    assert(
      bytes instanceof Uint8Array && bytes.join() === "0,1,254,255",
      `bytes: ${bytes}`,
    );
    // Leaving reaches the other side through the topic server.
    await call(local, "TELL", { target: remote, type: "LEAVE", payload: "t" });
    await eventually(
      () => call<ActorId[]>(local, "CONTACTS"),
      (c) => c.length === 0,
      "leave removes the contact",
    );
  } finally {
    postal.closeRemote("test done");
    child.kill();
    await child.status;
    await child.stdout.cancel().catch(() => {});
    for (const client of relay.clients) client.close();
    await relay.server.shutdown();
    resetHub();
  }
}

Deno.test({
  name: "topic members on two hubs find each other (local member first)",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: () => scenario(false),
});

Deno.test({
  name: "topic members on two hubs find each other (remote member first)",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: () => scenario(true),
});

Deno.test({
  name: "topic members find each other by re-announcing when both joins were lost",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: () => scenario(true, 2),
});
