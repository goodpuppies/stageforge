# StageForge Design Invariants

Core rules for building StageForge itself and applications on top of it.

## 1. Keep the main thread minimal

`PostalService` on the main thread is a **runtime and enabler**, not an application host. It exists only to do what cannot happen inside a worker:

- Spawn and supervise worker/process actors and route their messages.
- Own the process's remote carrier (`registerRemoteCarrier`, e.g. iroh) and topic signaling client.
- Bridge strictly main-thread-only platform APIs (browser DOM events, `OffscreenCanvas`, `RTCPeerConnection` / `<video>`, OS process signals).

All application state, rendering, media multiplexing, auth, and orchestration belong in **actors**, not on the main thread.

## 2. The main thread is a non-shareable proto-actor (`System`)

When a worker actor needs main-thread-only capabilities (like DOM events or browser `RTCPeerConnection`), it talks to `PostalService` through the reserved **`System`** address:

- `PostalService` mirrors `PostMan`'s handler construction for local `System` messages and supports local `Transport.open` / `Transport.accept` (e.g. `messageport` for zero-copy `OffscreenCanvas` / `ImageBitmap` transfer).
- **`System` is not a real `ActorId`**: it never joins topics, cannot be advertised in records, and can never be addressed by remote processes. It is strictly a local runtime boundary for this process's own actors.

## 3. No hub-to-hub / main-thread shared-hub systems

Never build "connect two `PostalService` hubs" machinery (hub IDs, hub-level transport negotiation, hub link upgrades, or global hub state):

- `PostalService` maintains at most one dumb `RemoteConnection` per remote process to forward ordinary actor messages.
- **Actors do the real work**: actors discover peer actors through topics, authenticate each other over the encrypted actor route, and negotiate direct transports (`Transport.open` / `Transport.accept` with `establish(ctx)` + `TRANSPORTSIGNAL`) between themselves.

## 4. Topic names are discovery, not security

The topic server is a dumb public relay (replaceable by a DHT):

- A topic record only says *"this actor exists on this topic and can be reached via this publishable route (e.g. iroh endpoint ID)"*.
- Secrets, URLs, tokens, and SDP offers never go on the topic server — they travel only over the encrypted peer connection after discovery, and every actor enforces its own authentication/authorization.

## 5. Generalized, modular transports

`Transport.ts` only owns **selection** (`TRANSPORTOFFER` by locality + reach) and a **scoped bidirectional signaling channel** (`TRANSPORTSIGNAL` with optional `transfer`, alive until `transport.closed`). Individual transport kinds (`messageport`, `websocket`, `webtransport`, `webrtc-video`, etc.) live in modular plugins implementing `establish(ctx)` so new transports never require changing StageForge's core.
