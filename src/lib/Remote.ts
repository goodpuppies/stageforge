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
import type { ActorId, Message } from "./types.ts";
import type { TopicRecord } from "./SignalingClient.ts";
import { System } from "./types.ts";
import {
  decodeWebSocketWorkerMessage,
  encodeWebSocketWorkerMessage,
} from "./webSocketWorkerCodec.ts";

/** A connection to another process that moves structured messages. */
export interface Carrier {
  send(data: unknown): void;
  onmessage: ((data: unknown) => void) | null;
  onclose: ((reason?: string) => void) | null;
  close(reason?: string): void;
}

/** How this process is reached from others (see `PostalService.registerRemoteCarrier`). */
export type RemoteCarrierKind = {
  kind: string;
  /** Safe to put in a public topic record: an iroh node id, never a URL plus secret. */
  publishable: boolean;
  /** Start accepting connections; resolves with the endpoint peers connect to. */
  listen(accept: (carrier: Carrier) => void): Promise<unknown>;
  connect(endpoint: unknown): Promise<Carrier>;
};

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
  detachProxy(actorId: ActorId): boolean;
  deliver(message: Message): Promise<void>;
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
  #routes = new Set<ActorId>();
  #isClosed = false;
  #resolveClosed!: (reason: string) => void;

  constructor(
    private readonly host: RemoteHost,
    private readonly carrier: Carrier,
    readonly kind: string,
    public endpoint: unknown,
  ) {
    this.closed = new Promise((resolve) => this.#resolveClosed = resolve);
    carrier.onclose = (reason) => this.#ended(reason ?? "closed");
    carrier.onmessage = (data) => this.#receive(data as Message);
  }

  get isClosed(): boolean {
    return this.#isClosed;
  }

  routes(): ActorId[] {
    return [...this.#routes];
  }

  /** Route messages for a remote actor over this connection. No-op if it has a route already. */
  attach(actorId: ActorId): void {
    if (this.#isClosed || this.host.hasRoute(actorId)) return;
    this.host.attachProxy(actorId, new RemoteRoute(this), {
      transport: this.kind,
      endpoint: this.endpoint,
    });
    this.#routes.add(actorId);
  }

  send(message: Message): void {
    if (this.#isClosed) return;
    this.carrier.send(message);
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
    if (!this.host.hasRoute(from)) this.attach(from);
    if (message.type === TOPIC_RECORD) {
      const record = message.payload as TopicRecord | null;
      // An actor speaks only for itself.
      if (record?.actorId === from) this.host.topicRecord(record, this);
      return;
    }
    const rawHints = (message as Message & { _contactRoutes?: ContactRouteHint[] })._contactRoutes;
    if (
      (message.type === "ADDCONTACT" || message.type.startsWith("ADDCONTACT:")) &&
      Array.isArray(rawHints) && rawHints.length > 0
    ) {
      const clean = { ...message } as Message & { _contactRoutes?: unknown };
      delete clean._contactRoutes;
      void this.#deliverContact(clean, rawHints);
      return;
    }
    void this.host.deliver(message).catch((error) =>
      console.error("[stageforge] remote delivery failed:", error)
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
            console.error(`[stageforge] eager contact dial for ${hint.actorId} failed:`, error)
          ),
        );
      }
    }
    if (dials.length > 0) await Promise.all(dials);
    await this.host.deliver(message).catch((error) =>
      console.error("[stageforge] remote contact delivery failed:", error)
    );
  }

  #ended(reason: string): void {
    if (this.#isClosed) return;
    this.#isClosed = true;
    this.carrier.onmessage = null;
    this.carrier.onclose = null;
    for (const id of this.#routes) this.host.detachProxy(id);
    this.#routes.clear();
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
