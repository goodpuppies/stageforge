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

/** The topic server's behaviour: every text frame to every client. */
function startRelay() {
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

async function scenario(childFirst: boolean) {
  resetHub();
  const relay = startRelay();
  const postal = new PostalService();
  postal.registerLinkCarrier(testWebSocketCarrier());
  postal.initSignalingClient(relay.url);
  const local = await postal.add("./actors/topicPeer.ts", import.meta.url);
  const call = <T>(target: ActorId, type: string, payload: unknown = null) =>
    postal.PostMessage({ target, type, payload }, true) as Promise<T>;
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "-A",
      new URL("./topicChild.ts", import.meta.url).href,
      relay.url,
    ],
    stdout: "piped",
    stderr: "inherit",
  }).spawn();
  try {
    if (childFirst) {
      // Let the child join before we do: we learn of it only through its hub's introduction.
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
    assert(postal.links().length === 1, `links: ${postal.links().length}`);
    // The route works both ways: the remote actor answers, and it knows us too.
    assert(
      await call(local, "ASK", remote) === remote,
      "remote answers through the link",
    );
    const theirs = await eventually(
      () => call<ActorId[]>(remote, "CONTACTS"),
      (c) => c.includes(local),
      "remote member learns the local one",
    );
    assert(theirs.length === 1, JSON.stringify(theirs));
    // Leaving reaches the other side through the topic server.
    await call(remote, "LEAVE", "t");
    await eventually(
      () => call<ActorId[]>(local, "CONTACTS"),
      (c) => c.length === 0,
      "leave removes the contact",
    );
  } finally {
    for (const link of postal.links()) link.close("test done");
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
