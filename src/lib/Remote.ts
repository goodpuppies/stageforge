/**
 * Remote actors: routes to actors in other processes, on other machines or in browser pages.
 *
 * A process reaches others through one carrier kind (an iroh node in PetPlay, see
 * `PostalService.registerRemoteCarrier`). Topics say which actor is where: a topic record
 * carries the actor's id and the endpoint of its process's carrier. The hub dials that endpoint
 * once per remote process and routes every remote actor there over the one connection.
 *
 * A connection carries ordinary actor messages, each with its own `address`, so it needs no
 * framing of its own and no identity for the hub: a message from an actor the hub has no route
 * to teaches it one (the reply path), and a message for an actor that is not local here is
 * dropped, so a connection never relays.
 *
 * One message type is the hubs' own: `TOPICRECORD`, a topic record sent straight over a fresh
 * connection. The topic server keeps nothing, so a member that joins late never hears the
 * records of earlier ones; the earlier member, which does hear the late one, dials it and sends
 * its own record along. Records arriving this way are handled exactly like the server's.
 */
import { getLogger } from "@logtape/logtape";
import type { ActorId, Message } from "./types.ts";
import type { TopicRecord } from "./SignalingClient.ts";
import { System } from "./types.ts";

const log = getLogger(["stageforge", "remote"]);
import {
  decodeWebSocketWorkerMessage,
  encodeWebSocketWorkerMessage,
} from "./webSocketWorkerCodec.ts";

/** Trust tier of a remote carrier connection. */
export type CarrierTier = "discovery" | "direct";

/** A connection to another process that moves structured messages. */
export interface Carrier {
  send(data: unknown): void;
  onmessage: ((data: unknown) => void) | null;
  onclose: ((reason?: string) => void) | null;
  close(reason?: string): void;
  /** Authenticated remote peer identity (e.g. iroh EndpointId), when the carrier provides one. */
  readonly peer?: string;
  /** Connection trust tier: relay-only `"discovery"` or upgraded `"direct"` P2P. */
  readonly tier?: CarrierTier;
  /** TLS 1.3 channel binding (base64url) exported from this carrier's transport session. */
  readonly channelBinding?: string;
  /** Negotiated TLS key exchange group name (e.g. `X25519MLKEM768`), when available. */
  readonly kex?: string;
  /** Whether the carrier's own peer authentication is post-quantum (false while iroh uses Ed25519). */
  readonly pqAuth?: boolean;
}

/** How this process is reached from others (see `PostalService.registerRemoteCarrier`). */
export type RemoteCarrierKind = {
  kind: string;
  /** Safe to put in a public topic record: an iroh node id, never a URL plus secret. */
  publishable: boolean;
  /** Start accepting connections; resolves with the endpoint peers connect to. */
  listen(accept: (carrier: Carrier) => void): Promise<unknown>;
  connect(endpoint: unknown): Promise<Carrier>;
  /** Optional direct-P2P endpoint (never published on topic servers), revealed only after trust. */
  directEndpoint?(): Promise<unknown>;
  /** Allowlist a trusted peer's direct endpoint id. */
  allowDirect?(peerId: string): void;
  /** Revoke a peer's direct endpoint id and close its direct connections. */
  revokeDirect?(peerId: string): void;
  /** Dial a trusted peer's direct endpoint over the direct P2P carrier. */
  connectDirect?(endpoint: unknown): Promise<Carrier>;
};

/** Decides whether an incoming remote message may be delivered to a local actor. */
export type RemoteMessagePolicy = (
  message: Message,
  connection: RemoteConnection,
) => boolean;

/** Route metadata attached by PostalService when an `ADDCONTACT` message crosses a remote link. */
export type ContactRouteHint = {
  actorId: ActorId;
  /** True when the contact lives in the sending process (attach directly to this connection). */
  sameConnection?: boolean;
  /** Carrier routes when the contact lives on a third-party peer (dialed eagerly on receive). */
  routes?: Array<{ transport: string; endpoint: unknown }>;
};

/** The parts of PostalService a connection uses. */
export interface RemoteHost {
  isLocal(actorId: ActorId): boolean;
  hasRoute(actorId: ActorId): boolean;
  attachProxy(
    actorId: ActorId,
    worker: Worker,
    metadata?: { transport?: string; endpoint?: unknown },
  ): ActorId;
  /** Replace an existing external proxy's route (e.g. upgrading from discovery to direct). */
  replaceProxy?(
    actorId: ActorId,
    worker: Worker,
    metadata?: { transport?: string; endpoint?: unknown },
  ): ActorId;
  detachProxy(actorId: ActorId, expectedWorker?: Worker): boolean;
  deliver(message: Message): Promise<void>;
  /** Optional policy gate for incoming remote messages. */
  allowRemoteMessage?: RemoteMessagePolicy;
  /**
   * Whether `connection` may accept/adopt messages claiming `fm === actorId` when `actorId`
   * already has a route elsewhere. Prevents cross-peer `fm` spoofing and route hijacking.
   */
  canAdoptRoute?(actorId: ActorId, connection: RemoteConnection): boolean;
  /** A topic record sent over this connection by the actor it describes. */
  topicRecord(record: TopicRecord, connection: RemoteConnection): void;
  /** Describe how peers can reach `actorId` when sharing it via `ADDCONTACT`. */
  describeContact(actorId: ActorId): ContactRouteHint | null;
  /** Eagerly dial a third-party peer and attach `actorId` to its connection. */
  ensureRoute(
    actorId: ActorId,
    routes: Array<{ transport: string; endpoint: unknown }>,
  ): Promise<void>;
}

export const TOPIC_RECORD = "TOPICRECORD";

/** One connection to another process, with the routes to remote actors that use it. */
export class RemoteConnection {
  readonly closed: Promise<string>;
  readonly peerId: string | null;
  readonly tier: CarrierTier;
  readonly channelBinding: string | null;
  readonly kex: string | null;
  readonly transportPqAuth: boolean;
  /** True once this connection's peer identity is PQ-verified (either by transport or app channel binding). */
  verified: boolean;
  #routes = new Map<ActorId, Worker>();
  /** Outbound callback IDs we sent over this connection, so replies pass policy and drops fail fast. */
  #pendingCallbacks = new Map<string, { fm: ActorId; to: ActorId; type: string }>();
  #isClosed = false;
  #resolveClosed!: (reason: string) => void;

  constructor(
    private readonly host: RemoteHost,
    private readonly carrier: Carrier,
    readonly kind: string,
    public endpoint: unknown,
  ) {
    this.peerId = carrier.peer || null;
    this.tier = carrier.tier ?? "direct";
    this.channelBinding = carrier.channelBinding || null;
    this.kex = carrier.kex || null;
    this.transportPqAuth = carrier.pqAuth === true;
    this.verified = this.transportPqAuth || !this.channelBinding;
    this.closed = new Promise((resolve) => this.#resolveClosed = resolve);
    carrier.onclose = (reason) => this.#ended(reason ?? "closed");
    carrier.onmessage = (data) => this.#receive(data as Message);
  }

  get isClosed(): boolean {
    return this.#isClosed;
  }

  routes(): ActorId[] {
    return [...this.#routes.keys()];
  }

  /** The route worker registered for `actorId` on this connection, if any. */
  routeWorker(actorId: ActorId): Worker | undefined {
    return this.#routes.get(actorId);
  }

  /** Route messages for a remote actor over this connection. */
  attach(actorId: ActorId, options?: { replace?: boolean }): void {
    if (this.#isClosed) return;
    if (this.#routes.has(actorId)) return;
    const hasExisting = this.host.hasRoute(actorId);
    if (hasExisting && !options?.replace) return;
    const route = new RemoteRoute(this);
    const metadata = { transport: this.kind, endpoint: this.endpoint };
    if (hasExisting && this.host.replaceProxy) {
      this.host.replaceProxy(actorId, route, metadata);
    } else if (!hasExisting) {
      this.host.attachProxy(actorId, route, metadata);
    } else {
      return;
    }
    this.#routes.set(actorId, route);
  }

  send(message: Message): void {
    const isRequest = (message as { reply?: boolean }).reply !== true;
    const colon = typeof message?.type === "string" ? message.type.indexOf(":") : -1;
    if (this.#isClosed) {
      if (isRequest && colon > 0 && typeof message.address?.to === "string") {
        this.#rejectPending(
          { fm: message.address.fm, to: message.address.to as ActorId, type: message.type },
          "connection already closed",
        );
      }
      return;
    }
    if (isRequest && colon > 0 && typeof message.address?.to === "string") {
      const cbId = message.type.slice(colon + 1);
      if (cbId) {
        this.#pendingCallbacks.set(cbId, {
          fm: message.address.fm,
          to: message.address.to as ActorId,
          type: message.type,
        });
        // Cap memory if a remote peer never replies.
        if (this.#pendingCallbacks.size > 4096) {
          const oldest = this.#pendingCallbacks.keys().next().value;
          if (oldest !== undefined) this.#pendingCallbacks.delete(oldest);
        }
      }
    }
    if ("_channelBinding" in message) {
      const clean = { ...message };
      delete clean._channelBinding;
      this.carrier.send(clean);
      return;
    }
    this.carrier.send(message);
  }

  /**
   * Whether `message` answers a request sent over this connection, which skips the policy and counts
   * once. The other side knows the id of every request it gets, so the id alone proves nothing: the
   * answer must be of the same type, from the actor that was asked, to the one that asked.
   */
  #takeReply(message: Message, callbackId: string): boolean {
    const pending = this.#pendingCallbacks.get(callbackId);
    if (
      !pending || pending.type !== message.type || pending.to !== message.address.fm ||
      pending.fm !== message.address.to
    ) return false;
    return this.#pendingCallbacks.delete(callbackId);
  }

  #rejectPending(
    pending: { fm: ActorId; to: ActorId; type: string },
    reason: string,
  ): void {
    if (!this.host.isLocal(pending.fm)) return;
    const colon = pending.type.indexOf(":");
    const baseType = colon > 0 ? pending.type.slice(0, colon) : pending.type;
    void this.host.deliver({
      address: { fm: pending.to, to: pending.fm },
      type: pending.type,
      reply: true,
      payload: {
        __actorError: {
          message: `remote connection closed (${reason})`,
          type: baseType,
          event: "connection-closed",
        },
      },
    }).catch(() => {});
  }

  describeContact(actorId: ActorId): ContactRouteHint | null {
    return this.host.describeContact(actorId);
  }

  close(reason = "closed"): void {
    if (this.#isClosed) return;
    this.carrier.close(reason);
    this.#ended(reason);
  }

  #receive(message: Message): void {
    const to = message?.address?.to;
    const from = message?.address?.fm;
    if (
      typeof message?.type !== "string" || typeof to !== "string" || !from ||
      from === System
    ) return;
    if (!this.host.isLocal(to)) return;
    // A remote connection may never impersonate a local actor.
    if (this.host.isLocal(from)) {
      log.warning("dropped remote message spoofing local actor {from} on {tier} connection", {
        from,
        tier: this.tier,
      });
      return;
    }
    if (!this.host.hasRoute(from)) {
      this.attach(from);
    } else if (!this.#routes.has(from)) {
      if (this.host.canAdoptRoute?.(from, this)) {
        // Legitimate upgrade from discovery -> direct (or same-peer direct reconnect).
        this.attach(from, { replace: true });
      } else {
        log.warning(
          "dropped remote message spoofing routed actor {from} from peer {peer} ({tier})",
          { from, peer: this.peerId ?? "unknown", tier: this.tier },
        );
        return;
      }
    }
    if (message.type === TOPIC_RECORD) {
      const record = message.payload as TopicRecord | null;
      // An actor speaks only for itself.
      if (record?.actorId === from) this.host.topicRecord(record, this);
      return;
    }
    const colon = message.type.indexOf(":");
    const isExpectedReply = colon > 0 && this.#takeReply(message, message.type.slice(colon + 1));
    if (!isExpectedReply && this.host.allowRemoteMessage && !this.host.allowRemoteMessage(message, this)) {
      if (colon > 0) {
        const baseType = message.type.slice(0, colon);
        this.send({
          address: { fm: to as ActorId, to: from as ActorId },
          type: message.type,
          // Without this `send` takes it for a request, whose "answer" would pass the policy.
          reply: true,
          payload: {
            __actorError: {
              message: `remote message "${baseType}" rejected by policy`,
              type: baseType,
              event: "policy-rejected",
            },
          },
        });
      }
      return;
    }
    const rawHints = (message as Message & { _contactRoutes?: ContactRouteHint[] })._contactRoutes;
    // Always overwrite or clear `_channelBinding` from this local connection's TLS exporter so
    // a remote peer can never spoof it over the wire.
    const delivered = { ...message } as Message & { _contactRoutes?: unknown };
    if (this.channelBinding) delivered._channelBinding = this.channelBinding;
    else delete delivered._channelBinding;
    if (
      (delivered.type === "ADDCONTACT" || delivered.type.startsWith("ADDCONTACT:")) &&
      Array.isArray(rawHints) && rawHints.length > 0
    ) {
      delete delivered._contactRoutes;
      // Only trusted direct connections may trigger eager dials via `_contactRoutes`.
      if (this.tier === "direct") {
        void this.#deliverContact(delivered, rawHints);
      } else {
        void this.host.deliver(delivered).catch((error) =>
          log.error("remote delivery failed: {error}", { error })
        );
      }
      return;
    }
    void this.host.deliver(delivered).catch((error) =>
      log.error("remote delivery failed: {error}", { error })
    );
  }

  async #deliverContact(message: Message, hints: ContactRouteHint[]): Promise<void> {
    const dials: Promise<void>[] = [];
    for (const hint of hints) {
      if (!hint || typeof hint.actorId !== "string") continue;
      if (hint.sameConnection) {
        this.attach(hint.actorId);
      } else if (Array.isArray(hint.routes) && hint.routes.length > 0) {
        dials.push(
          this.host.ensureRoute(hint.actorId, hint.routes).catch((error) =>
            log.error("eager contact dial for {actorId} failed: {error}", {
              actorId: hint.actorId,
              error,
            })
          ),
        );
      }
    }
    if (dials.length > 0) await Promise.all(dials);
    await this.host.deliver(message).catch((error) =>
      log.error("remote contact delivery failed: {error}", { error })
    );
  }

  #ended(reason: string): void {
    if (this.#isClosed) return;
    this.#isClosed = true;
    this.carrier.onmessage = null;
    this.carrier.onclose = null;
    for (const [id, route] of this.#routes) this.host.detachProxy(id, route);
    this.#routes.clear();
    const pending = [...this.#pendingCallbacks.values()];
    this.#pendingCallbacks.clear();
    for (const entry of pending) {
      this.#rejectPending(entry, reason);
    }
    this.#resolveClosed(reason);
  }
}

/** Worker-shaped route for one remote actor: posts into its connection. */
class RemoteRoute extends EventTarget implements Worker {
  onmessage: ((this: Worker, ev: MessageEvent) => unknown) | null = null;
  onerror: ((this: Worker, ev: ErrorEvent) => unknown) | null = null;
  onmessageerror: ((this: Worker, ev: MessageEvent) => unknown) | null = null;
  constructor(private readonly connection: RemoteConnection) {
    super();
  }
  postMessage(raw: unknown): void {
    const message = raw as Message;
    // Only actor-to-actor messages cross: `System` means a hub, which is never remote.
    if (!message?.address || message.address.fm === System) return;
    if (message.type === "ADDCONTACT" || message.type.startsWith("ADDCONTACT:")) {
      const ids = Array.isArray(message.payload) ? message.payload : [message.payload];
      const hints: ContactRouteHint[] = [];
      for (const id of ids) {
        if (typeof id !== "string") continue;
        const hint = this.connection.describeContact(id as ActorId);
        if (hint) hints.push(hint);
      }
      if (hints.length > 0) {
        this.connection.send({ ...message, _contactRoutes: hints } as Message);
        return;
      }
    }
    this.connection.send(message);
  }
  /** Detaching a route never closes the connection; other routes share it. */
  terminate(): void {}
}

/** Adapt an open (or opening) WebSocket to a carrier: JSON text frames, BigInts and bytes kept. */
export function carrierFromWebSocket(socket: WebSocket): Carrier {
  let onmessage: ((data: unknown) => void) | null = null;
  const queue: unknown[] = [];
  const outgoing: string[] = [];
  let closing = false;
  const carrier: Carrier = {
    send(data) {
      const text = encodeWebSocketWorkerMessage(data);
      if (socket.readyState === WebSocket.OPEN) socket.send(text);
      else if (socket.readyState === WebSocket.CONNECTING) outgoing.push(text);
    },
    get onmessage() {
      return onmessage;
    },
    set onmessage(handler) {
      onmessage = handler;
      if (handler) { for (const data of queue.splice(0)) handler(data); }
    },
    onclose: null,
    close(reason) {
      closing = true;
      try {
        socket.close(1000, reason?.slice(0, 120));
      } catch {
        // Already closed.
      }
    },
  };
  socket.addEventListener("open", () => {
    for (const text of outgoing.splice(0)) socket.send(text);
  });
  socket.addEventListener("message", (event) => {
    if (typeof event.data !== "string") return;
    let data: unknown;
    try {
      data = decodeWebSocketWorkerMessage(event.data);
    } catch {
      return;
    }
    if (onmessage) onmessage(data);
    else queue.push(data);
  });
  socket.addEventListener("close", (event) => {
    if (!closing) {
      carrier.onclose?.(event.reason || `socket closed (${event.code})`);
    }
  });
  return carrier;
}
