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
    if (Date.now() > until) throw new Error(`${what}: last ${JSON.stringify(value)}`);
    await sleep(50);
    value = await read();
  }
  return value;
}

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

async function spawnChild(relayUrl: string, topic: string, role: string) {
  const child = new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", new URL("./contactChild.ts", import.meta.url).pathname, relayUrl, topic, role],
    stdout: "piped",
    stderr: "inherit",
  }).spawn();
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  while (!buf.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`child ${role} exited early`);
    buf += value;
  }
  reader.releaseLock();
  const info = JSON.parse(buf.slice(0, buf.indexOf("\n"))) as {
    liaison: ActorId;
    privateActor: ActorId;
  };
  return { child, ...info };
}

Deno.test({
  name: "ADDCONTACT shares same-peer and third-party routes without joining topics",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    PostalService.actors.clear();
    (PostalService as unknown as { topicRegistry: Map<unknown, unknown> }).topicRegistry.clear();

    const relay = startRelay();
    // Hub A (local) meets Hub B on topic-ab, and meets Hub C on topic-ac.
    // Hub B and Hub C NEVER share a topic!
    const childB = await spawnChild(relay.url, "topic-ab", "B");
    const childC = await spawnChild(relay.url, "topic-ac", "C");

    const postalA = new PostalService();
    postalA.registerRemoteCarrier(testWebSocketCarrier());
    postalA.initSignalingClient(relay.url);

    try {
      const liaisonA = await postalA.add("./actors/contactPeer.ts", import.meta.url);
      const privateA = await postalA.add("./actors/contactPeer.ts", import.meta.url);
      await postalA.PostMessage({ target: privateA, type: "SET_LABEL", payload: "A:private" }, true);
      await postalA.PostMessage({ target: liaisonA, type: "JOIN", payload: "topic-ab" }, true);
      await postalA.PostMessage({ target: liaisonA, type: "JOIN", payload: "topic-ac" }, true);

      // Wait until A's liaison discovers both B's liaison and C's liaison.
      await eventually(
        () => postalA.PostMessage({ target: liaisonA, type: "CONTACTS", payload: null }, true) as Promise<string[]>,
        (c) => c.includes(childB.liaison) && c.includes(childC.liaison),
        "A discovers B and C",
        4000,
      );

      // 1) Same-peer ADDCONTACT: A shares its private local actor with B (no topic involved).
      await postalA.PostMessage({
        target: liaisonA,
        type: "SHARE",
        payload: { to: childB.liaison, contacts: privateA },
      }, true);

      const pongA = await postalA.PostMessage({
        target: liaisonA,
        type: "ASK_PING",
        payload: { via: childB.liaison, target: privateA },
      }, true) as { label: string; id: string };
      assert(pongA.label === "A:private", `expected A:private, got ${JSON.stringify(pongA)}`);

      // 2) Third-party ADDCONTACT (eager dial): A introduces C's liaison to B.
      // B has never shared a topic or connection with C, so B must eagerly dial C on ADDCONTACT!
      await postalA.PostMessage({
        target: liaisonA,
        type: "SHARE",
        payload: { to: childB.liaison, contacts: [childC.liaison] },
      }, true);

      const pongC = await postalA.PostMessage({
        target: liaisonA,
        type: "ASK_PING",
        payload: { via: childB.liaison, target: childC.liaison },
      }, true) as { label: string; id: string };
      assert(pongC.label === "C:liaison", `expected C:liaison, got ${JSON.stringify(pongC)}`);
    } finally {
      postalA.closeRemote("test done");
      try { childB.child.kill("SIGKILL"); } catch { /* gone */ }
      try { childC.child.kill("SIGKILL"); } catch { /* gone */ }
      for (const c of relay.clients) c.close();
      await relay.server.shutdown();
    }
  },
});
