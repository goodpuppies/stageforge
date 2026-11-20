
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

Actors that can already message each other can negotiate a direct channel, using those ordinary
messages as the signaling path. Negotiation never finds peers; topics and routes do that.

```ts
import { Transport } from "@goodpuppies/stageforge";

// responder
Transport.accept("rdp.input", (channel) => {
  channel.onmessage = (event) => inject(event);
});

// initiator
const channel = await Transport.open(peer, { purpose: "rdp.input" });
channel.send({ x: 10, y: 20 });
channel.close("done");
```

The responder picks the first kind in the initiator's preference list that both sides can use
across their locality (same process, same host, network), and which side listens. Built-in kinds:

| Kind | Reach | Notes |
| --- | --- | --- |
| `messageport` | same process | MessageChannel between thread actors; bypasses the hub; transfers ArrayBuffers |
| `websocket` | host (loopback bind) or network | Deno listens on a lazily started server; single-use token per channel; binary frames for ArrayBuffers, JSON text otherwise |

Add kinds with `registerTransportKind({ kind, listenReach, connectReach, preferListener, listen,
connect })`; replace the WebSocket listener's bind or advertised URL with
`registerTransportKind(webSocketTransport({ hostname, publicUrl, reach }))`. Channels buffer
messages until `onmessage` is set and close when either actor shuts down gracefully
(`SHUTDOWN`). A MessagePort gives no signal if the peer's worker is terminated abruptly.
`TRANSPORTS` on any actor lists its open channels.

## Hub-to-hub links

A `PostalService` (one per process or browser page) links to another hub over one carrier and
routes remote actors over it. The carrier can be replaced by one negotiated over the link itself,
without losing or reordering messages:

```ts
const link = await postal.link(carrierFromWebSocket(socket)); // or any { send, onmessage, onclose, close }
link.attach(remoteActorId);           // local actors can now message it; replies route back
await link.upgrade({ kinds: ["websocket"] });
```

Each hub has an id (`postal.id`) that other hubs address it by; locally `System` still means the
hub. Messages from unknown remote actors attach a route automatically, so replies find their way.
To switch carriers, each side sends a `switch` marker as its last frame on the old carrier and
then sends only on the new one; a receiver holds new-carrier frames until the marker (or the old
carrier's close) arrives. The hub with the smaller id leads upgrades; `upgrade()` on the other
side asks it (`LINKUPGRADE`). A carrier that closes without a marker takes the link down and
detaches its routes. JSON carriers (WebSockets) do not carry transfers or typed arrays nested in
payloads.
