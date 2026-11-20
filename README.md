
# Stageforge

Actor routing, lifecycle and Worker-compatible transports.

## Externally owned actors and proxy routes

Use `postal.attachProxy(existingActorId, workerTransport, metadata?)` to import an actor that
is already running. It sends no INIT and waits for no LOADED. Incoming messages from the
Worker-shaped transport are wired back into normal Stageforge routing and callback handling.
The transport's `terminate()` must close only its local connection, never stop the remote actor
or its process. `postal.detachProxy(id)` removes that route without remote lifecycle commands.

For descriptor-based attachment, register a transport factory with
`postal.registerProxyTransport(kind, endpoint => workerTransport)`, then call
`postal.connectProxy(id, kind, endpoint)`. Actors can send System `ATTACHPROXY` messages with
`{ actorId, transport, endpoint }`, and `DETACHPROXY` with `{ actorId }`.
Discovery/connection readiness and identity validation remain the transport's responsibility.

Proxy entries have `ownership: "external"` in inspection metadata. Murder and graph reboot
only disconnect these entries; they do not send SHUTDOWN. Reload refuses external actors;
explicitly detach/reattach instead. Reattach preserves remote identity/state; a remote process
restart may supply a new actor ID that discovery must import. The existing Iroh ADDREMOTE
path uses the same ownership and response-routing implementation.

A locally owned actor routed through an Iroh debug proxy retains its local ownership and
original owner worker; normal shutdown/reload still reaches and releases that actor.

## Negotiated transports

Actors that can already message each other can negotiate a direct connection, a `Transport`,
using those ordinary messages as the signaling path. Negotiation never finds peers; topics do
that.

```ts
import { Transport } from "@goodpuppies/stageforge";

// responder
Transport.accept("rdp.input", (transport) => {
  transport.onmessage = (event) => inject(event);
});

// initiator
const transport = await Transport.open(peer, { purpose: "rdp.input" });
transport.send({ x: 10, y: 20 });
transport.close("done");
```

The responder picks the first kind in the initiator's preference list that both sides can use
across their locality (same process, same host, network), and which side listens. Built-in kinds:

| Kind | Reach | Notes |
| --- | --- | --- |
| `messageport` | same process | MessageChannel between thread actors; bypasses the hub; transfers ArrayBuffers |
| `websocket` | host (loopback bind) or network | Deno listens on a lazily started server; single-use token per transport; binary frames for ArrayBuffers, JSON text otherwise |

Add kinds with `registerTransportKind({ kind, listenReach, connectReach, preferListener, listen,
connect })`; replace the WebSocket listener's bind or advertised URL with
`registerTransportKind(webSocketTransport({ hostname, publicUrl, reach }))`. Transports buffer
messages until `onmessage` is set and close when either actor shuts down gracefully
(`SHUTDOWN`). A MessagePort gives no signal if the peer's worker is terminated abruptly.
`TRANSPORTS` on any actor lists its open transports.

## Topics and remote actors

`PostMan.setTopic(name)` makes actors that share a topic contacts (`ADDCONTACT`). With
`postal.initSignalingClient(url)`, membership also reaches other processes through the topic
server (`submodules/petplayserver` in PetPlay), which relays every record to every client and
keeps nothing. A record is `{type: "join" | "leave", topic, actorId, routes}`, where `routes` say
how to reach the actor's process at all. Each process has one remote carrier, and its endpoint
goes in public records, so it must be safe to publish:

```ts
postal.registerRemoteCarrier({
  kind: "iroh",
  publishable: true,                        // a node id is safe to publish; a URL plus token is not
  listen: (accept) => startEndpoint(accept), // resolves with the endpoint to publish
  connect: (endpoint) => dial(endpoint),     // resolves with a Carrier
});
```

A process that hears a join for a topic it has members in dials the joining actor's endpoint (one
connection per remote process), routes the actor over it, and sends its own members' records
along, since the late joiner cannot have heard them. Members are also re-announced every 15 s
(`initSignalingClient(url, { reannounceMs })`) for the race where neither side heard the other.

A connection carries ordinary actor messages with their own addresses. A message from an actor
with no route here teaches the reply route; a message for an actor that is not local is dropped,
so a connection never relays. Remote actors are reached from actors, not from the hub itself.
JSON carriers keep BigInts, `Uint8Array`s and `ArrayBuffer`s (bytes as base64) but no transfers.
Better paths are negotiated between the actors afterwards (`Transport.open`), never advertised.
