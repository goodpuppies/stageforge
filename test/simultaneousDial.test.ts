import { PostalService } from "../src/lib/PostalService.ts";
import { type Carrier, RemoteConnection, type RemoteHost } from "../src/lib/Remote.ts";
import type { ActorId, Message } from "../src/lib/types.ts";

function assertEquals(actual: unknown, expected: unknown, what: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${what}: ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
}

Deno.test("both sides dialed at once: messages on either connection arrive, other peers' do not", () => {
  PostalService.actors.clear();
  const postal = new PostalService();
  const inner = postal as unknown as {
    remoteHost: RemoteHost;
    track(connection: RemoteConnection): RemoteConnection;
  };
  const local = `peers@${crypto.randomUUID()}` as ActorId;
  const remote = `peers@${crypto.randomUUID()}` as ActorId;
  const got: string[] = [];
  const host: RemoteHost = {
    ...inner.remoteHost,
    isLocal: (id) => id === local,
    deliver: (message: Message) => {
      got.push(message.type);
      return Promise.resolve();
    },
  };
  const open = (peer: string) => {
    const carrier: Carrier = { peer, tier: "discovery", send() {}, close() {}, onmessage: null, onclose: null };
    const connection = inner.track(new RemoteConnection(host, carrier, "test", null));
    const receive = (type: string) =>
      carrier.onmessage?.({ address: { fm: remote, to: local }, type, payload: null });
    return { connection, receive };
  };
  const dialed = open("friend"), incoming = open("friend"), stranger = open("stranger");
  dialed.connection.attach(remote);
  incoming.receive("INCOMING");
  dialed.receive("DIALED");
  stranger.receive("STRANGER");
  assertEquals(got, ["INCOMING", "DIALED"], "delivered");
  PostalService.actors.clear();
});
