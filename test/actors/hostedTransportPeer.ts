import {
  type ActorId,
  actorState,
  messages,
  PostMan,
  type Transport,
  webSocketTransport,
} from "../../mod.ts";

function spawn(label: string): PostMan {
  const held = new Map<string, Transport>();
  const children: PostMan[] = [];
  const actor: PostMan = new PostMan(
    actorState({ name: "hostedTransportPeer" }),
    {
      SPAWN: async (name: string) => {
        const child = spawn(name);
        children.push(child);
        await child.ready;
        return child.id;
      },
      DROP: async (index: number) => {
        await children[index].dispose();
        return true;
      },
      WEBSOCKET: () => {
        actor.transports.registerKind(webSocketTransport());
        return true;
      },
      KINDS: () => actor.transports.kinds(),
      OPEN: async (
        payload: { peer: ActorId; kinds?: string[]; purpose?: string },
      ) => {
        const transport = await actor.transports.open(payload.peer, {
          purpose: payload.purpose ?? "echo",
          kinds: payload.kinds,
        });
        held.set(transport.id, transport);
        const hello = await new Promise((resolve) => {
          messages(transport).onmessage = resolve;
        });
        return { id: transport.id, kind: transport.kind, hello };
      },
      PING: async (payload: { id: string; value: string }) => {
        const transport = held.get(payload.id)!;
        const reply = new Promise((resolve) => {
          messages(transport).onmessage = resolve;
        });
        messages(transport).send(payload.value);
        return await reply;
      },
      CLOSED: (id: string) => held.get(id)?.isClosed ?? null,
    },
  );
  actor.transports.accept("echo", (transport) => {
    held.set(transport.id, transport);
    const layer = messages(transport);
    layer.onmessage = (value) => layer.send({ label, value });
    layer.send({ label, peer: transport.peer });
  });
  return actor;
}

spawn("primary");
