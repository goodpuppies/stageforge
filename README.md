
# Stageforge

Actor routing, lifecycle and Worker-compatible transports.

## PostMan instances in one worker

The first `new PostMan(state, handlers)` in a worker is its primary actor. Existing static
`PostMan.PostMessage`, `create`, `client`, `shutdown`, `setTopic` and `delTopic` calls still use
that primary actor. The same methods are available on each instance, bound to its own identity.
Handlers receive `(payload, message)`; `message.address.fm` is the sender even across awaits.

Construct another PostMan in the same worker to host an independently addressable actor whose
handlers can close over local objects:

```ts
const display: PostMan = new PostMan(actorState({ name: "display" }), {
  DESCRIBE: () => model.snapshot(),
  MOVE: (pose, message) => model.move(message.address.fm, pose),
});
await display.ready;
// Advertise display.id to peers using the application's existing discovery mechanism.
// Instance clients send as this display, including in asynchronous callbacks.
const viewer = display.client<ViewerApi>(viewerId);
await viewer.UPDATED(model.snapshot());
// Runs the display's shutdown hook and removes its route; the host worker stays alive.
await display.dispose();
```

Each instance owns its state, handlers and actor identity. All instances share the worker's
execution and failure boundary, and incoming calls can overlap while awaiting: there is no
serialized mailbox. `ready` waits for primary initialization or hosted registration and its
`__INIT__` hook, respectively. Wait for it before advertising a hosted ID. Hosted initialization
failure removes the route. A hosted actor appears in inspection with `hostActorId`; shutting down
or reloading its host removes its hosted actors first. Hosted actors cannot independently reload
the shared worker; reload their host instead. A host reload must recreate and advertise its
hosted actors, whose IDs are new.

Each PostMan owns a transport scope, including kinds, acceptors, signaling and open connections:

```ts
display.transports.registerKind(webSocketTransport());
display.transports.accept("display.input", transport => {
  messages(transport).onmessage = input => model.input(input);
});
const transport = await display.transports.open(viewerId, { purpose: "display.input" });
const active = display.transports.list();
```

Hosted scopes start with the built-in `messageport` kind; register any additional kinds on each
instance that needs them. Identical purpose names on different actors are independent. Static
`Transport.accept/open`, `registerTransportKind` and `listTransports` still use the primary actor
(or System on the hub). Disposing an actor closes its own connections and cancels its pending
negotiations, without affecting its host or siblings. Connections that finish setup after
cancellation are closed instead of being delivered. Actor-to-actor signaling retains each
instance's identity; inbound offers, signals and cancellations are checked against the sender.

Same-worker actor messages are dispatched locally, asynchronously and with structured cloning.
This also allows hosted actors inside one IPC worker to exchange MessagePorts without trying to
transfer them through the hub's cross-process connection.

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
that. `transport.connection` is the kind's own object (a `MessagePort`, a `WebSocket`, a
WebTransport session), used with its own API. Stageforge's message layer is optional on top:

```ts
import { messages, Transport } from "@goodpuppies/stageforge";

// responder
Transport.accept("rdp.input", (transport) => {
  messages(transport).onmessage = (event) => inject(event);
});

// initiator
const transport = await Transport.open(peer, { purpose: "rdp.input" });
const m = messages(transport);   // values in order, buffered until onmessage, close reasons
m.send({ x: 10, y: 20 });
m.close("done");

// or the raw connection
const socket = (await Transport.open(peer, { purpose: "feed", kinds: ["websocket"] }))
  .connection as WebSocket;
```

The responder picks the first kind in the initiator's preference list that both sides can use
across their locality (same process, same host, network), and which side listens.

Kinds are modules, registered per actor the way worker wrappers are registered per hub:
`registerTransportKind({ kind, listenReach, connectReach, preferListener, listen, connect })`,
where `listen`/`connect` resolve with `{ connection, closed, close(reason), frames?() }`;
`frames` is how the message layer rides on that connection, if it can. Stageforge ships two:

| Kind | Registered | Reach | Notes |
| --- | --- | --- | --- |
| `messageport` | by default | same process | MessageChannel between thread actors; bypasses the hub; transfers ArrayBuffers |
| `websocket` | `registerTransportKind(webSocketTransport({ hostname, publicUrl, reach }))` | host (loopback bind) or network | Deno listens on a lazily started server; single-use token per transport; message layer: binary frames for ArrayBuffers, JSON text otherwise |

Applications add their own (PetPlay: WebTransport through its media server). Transports close
when their actor shuts down gracefully (`SHUTDOWN`). `transport.closed` reports what the kind
can see: a raw MessagePort gives no signal when the other end goes away, so use the message
layer's close (which sends the reason) where that matters. `TRANSPORTS` on any actor lists its
open transports.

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

## Shared state (experimental)

State that several actors have the same of, on one machine or many. One of them owns it; the others
have a copy, and ask the owner to change it. Actor messages may get lost, so this confirms and resends.

```ts
import { type ActorId, actorState, PostMan, sharedState } from "@goodpuppies/stageforge";

const shared = sharedState({ points: 0, color: "pink" }, {
  actions: { add: (state, by: number) => ({ points: state.points + by }) },
  events: { cheer: ({ loud }: { loud: boolean }, who) => console.log(who.name, loud) },
  allow: ({ keys }, who) => who.owner || !keys.includes("color"),
});

new PostMan(actorState({ name: "score", shared }), {
  START: ({ owner }: { owner: ActorId | null }) => shared.start({ owner, name: "Ann" }), // null: this one.
});
```

`PostMan` finds it in the actor's state. It handles its messages, keeps it over a hot reload (the actor's
own `__SNAPSHOT__` is only for the rest), and says goodbye when the actor stops. An actor can have
several, told apart by the name of their field.

| | |
| --- | --- |
| `shared.get()`, `shared.subscribe(listener)` | The state, which is the same object until it changes |
| `shared.set({ color: "gold" })` | Changes fields. Shows here at once; the last one the owner hears wins |
| `shared.do.add(2)` | Runs an action, for changes that depend on the old value. Counts exactly once |
| `shared.live({ x })` | For what moves every frame: sent once, never confirmed, and made a change when it stops |
| `await shared.hold("x")` | Tries to have a field to oneself: `{ ok: true }`, or `{ ok: false, holder }` |
| `shared.release({ x: 3 })`, `holder("x")` | Lets go, with a final value; who has it |
| `shared.send.cheer({ loud: true })` | An event: runs once for everyone, or gets lost |
| `shared.people`, `me`, `isOwner` | Who has it open |
| `shared.now()` | The owner's clock, for "began 12 s ago" |
| `shared.whenReady()`, `connected`, `settled()` | A copy has the state; hears the owner; has had its answers |

While someone holds a field, whatever anyone else does to it is refused, the owner included. `set`, `live`
and actions return `false` when that is known here already. `live` holds what it moves until it stops. A
holder who is gone, or silent for 1.5 s, loses it.

An action runs on the side that asks and again at the owner, so it must only use what it is given. A copy
may skip versions: it goes straight to the newest. The state is plain JSON, 64 KB at most, sent whole on
each change. A copy goes on when the owner comes back, and there is no new owner when it does not.

`SHARED_STATE_RUNS=3000 deno test -A test/sharedState.test.ts` runs more of its simulated bad networks.

## Hot reload

`await postal.enableHotReload({ check: ["deno", "task", "check"] })` watches the module graph
of every local actor and of the main process (Deno only). On a change it runs `check` (nothing
applies unless it passes), emits the changed files exactly as Deno does, and patches them into
each isolate that loaded them through V8's `Debugger.setScriptSource` (`src/lib/HotPatch.ts`).
Nothing restarts: module variables, timers, sockets and child processes survive, existing
closures run the new code from their next call, and the actor's `__HOTPATCHED__` hook runs
(for example to re-render).

A patch is refused when it changes the module's top-level code (imports, exports, constants,
the handler object) or `__INIT__`, since those already ran, or when V8 blocks it. The actor
then reloads instead (snapshot, shutdown, recreate with the same id, restore) if it defines
`__SNAPSHOT__`. An actor that its owner can make anew defines `__HOTREPLACE__` instead, which asks
the owner to do so. Otherwise, like a refused patch to the main process, it is reported as needing
a restart. Files whose check failed are applied with the save that makes it pass.
