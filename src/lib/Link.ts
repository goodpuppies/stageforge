/**
 * Hub-to-hub links: one PostalService talking to another (another process, host or browser page)
 * over a single carrier, with routes to remote actors added over it.
 *
 * A link starts on whatever carrier the two hubs first reach each other by (a topic's iroh route,
 * a WebSocket from a page to its gateway) and can move to a better one negotiated over itself:
 *
 * ```ts
 * const link = await postal.link(carrierFromWebSocket(socket));
 * link.attach(remoteActorId);          // route a remote actor over this link
 * await link.upgrade({ kinds: ["websocket"] });
 * ```
 *
 * Wire frames on a carrier: `{k: "hello", hub}` once each way, `{k: "m", m: message}` for actor
 * messages, and `{k: "switch"}`, the last frame a side sends on a carrier it is leaving.
 *
 * Switching keeps order and loses nothing: a side that adopts a new carrier sends `switch` on the
 * old one and from then on sends only on the new one. A receiver holds frames arriving on the new
 * carrier until it has received `switch` (or a close) on the old one, then delivers them. The
 * hub with the smaller id leads upgrades, so both sides adopt carriers in the same order.
 */
import type { ActorId, Message } from "./types.ts";
import { System } from "./types.ts";
import {
  type OpenOptions,
  Transport,
  type TransportEndpoint,
} from "./Transport.ts";
import {
  decodeWebSocketWorkerMessage,
  encodeWebSocketWorkerMessage,
} from "./webSocketWorkerCodec.ts";

/** What a link runs over. A negotiated `Channel` is one. */
export interface Carrier {
  send(data: unknown): void;
  onmessage: ((data: unknown) => void) | null;
  onclose: ((reason?: string) => void) | null;
  close(reason?: string): void;
}

/** A way for hubs to reach each other at all, for topics (see PostalService.registerLinkCarrier). */
export type LinkCarrierKind = {
  kind: string;
  /** Safe to put in a public topic record: an iroh node id, never a URL plus secret. */
  publishable: boolean;
  /** Start accepting carriers; resolves with the endpoint peers connect to. */
  listen(accept: (carrier: Carrier) => void): Promise<unknown>;
  connect(endpoint: unknown): Promise<Carrier>;
};

type Frame =
  | { k: "hello"; hub: ActorId; dialer?: ActorId | null }
  | { k: "m"; m: Message }
  | { k: "switch" };

/** The parts of PostalService a link uses. */
export interface LinkHost {
  readonly id: ActorId;
  transportEndpoint(): TransportEndpoint;
  hasRoute(actorId: ActorId): boolean;
  attachProxy(
    actorId: ActorId,
    worker: Worker,
    metadata?: { transport?: string; endpoint?: unknown },
  ): ActorId;
  detachProxy(actorId: ActorId): boolean;
  deliver(message: Message): Promise<void>;
  forgetLink(link: PeerLink): void;
}

export const LINK_PURPOSE = "stageforge.link";

type CarrierState = { carrier: Carrier; leftByPeer: boolean };

export class PeerLink {
  remoteHub: ActorId | null = null;
  /** The hub that dialed this link, if either side said (used to drop duplicate links). */
  dialer: ActorId | null = null;
  /** Routes this link carried when it closed (to re-home them). */
  lastRoutes: ActorId[] = [];
  /** Number of carrier switches so far. */
  epoch = 0;
  /** Frames that arrived on a new carrier before the peer left the old one (held, not lost). */
  heldFrames = 0;
  readonly closed: Promise<string | undefined>;
  #resolveClosed!: (reason: string | undefined) => void;
  #isClosed = false;
  #ready: Promise<ActorId>;
  #resolveReady!: (hub: ActorId) => void;
  /** Carriers we still receive on, oldest first. We send only on the last one. */
  #carriers: CarrierState[] = [];
  /** Frames from carrier i (i > 0) held until carrier i-1 is left by the peer. */
  #held = new Map<Carrier, Frame[]>();
  #routes = new Set<ActorId>();
  #upgrading: Promise<void> = Promise.resolve();

  constructor(
    private readonly host: LinkHost,
    carrier: Carrier,
    options: { dialed?: boolean } = {},
  ) {
    this.closed = new Promise((resolve) => this.#resolveClosed = resolve);
    this.#ready = new Promise((resolve) => this.#resolveReady = resolve);
    if (options.dialed) this.dialer = host.id;
    this.#addCarrier(carrier);
    this.#send({ k: "hello", hub: host.id, dialer: this.dialer });
  }

  /** Resolves with the remote hub's id once both hellos crossed. */
  ready(): Promise<ActorId> {
    return this.#ready;
  }

  get isClosed(): boolean {
    return this.#isClosed;
  }

  routes(): ActorId[] {
    return [...this.#routes];
  }

  /** Route messages for a remote actor over this link. No-op if it already has a route. */
  attach(actorId: ActorId): ActorId {
    if (this.host.hasRoute(actorId)) return actorId;
    this.host.attachProxy(actorId, new LinkRoute(this, this.host.id), {
      transport: "link",
      endpoint: { hub: this.remoteHub },
    });
    this.#routes.add(actorId);
    return actorId;
  }

  /** Send an actor message to the peer hub. */
  post(message: Message): void {
    if (this.#isClosed) return;
    this.#send({ k: "m", m: message });
  }

  /**
   * Negotiate a new carrier over this link and move onto it. Either side may call it; the
   * follower asks the leader (smaller hub id) to run it, so carriers are adopted in one order.
   */
  upgrade(
    options: Omit<OpenOptions, "purpose" | "endpoint"> = {},
  ): Promise<void> {
    const remote = this.remoteHub;
    if (!remote) return Promise.reject(new Error("Link is not ready"));
    if (this.host.id > remote) {
      return this.host.transportEndpoint().post<void>(remote, "LINKUPGRADE", {
        kinds: options.kinds,
        params: options.params,
      });
    }
    const run = this.#upgrading.then(async () => {
      const channel = await Transport.open(remote, {
        ...options,
        purpose: LINK_PURPOSE,
        endpoint: this.host.transportEndpoint(),
      });
      this.adopt(channel);
    });
    this.#upgrading = run.catch(() => {});
    return run;
  }

  /** Start sending on `carrier`; the old carrier carries a switch marker as its last frame. */
  adopt(carrier: Carrier): void {
    if (this.#isClosed) {
      carrier.close("link closed");
      return;
    }
    this.#send({ k: "switch" });
    this.#addCarrier(carrier);
    this.epoch++;
    // The peer may have left the previous carrier before we adopted this one.
    this.#retire();
  }

  close(reason = "link closed"): void {
    if (this.#isClosed) return;
    this.#isClosed = true;
    for (const { carrier } of this.#carriers) {
      carrier.onclose = null;
      carrier.close(reason);
    }
    this.#carriers = [];
    this.#held.clear();
    this.lastRoutes = [...this.#routes];
    for (const id of this.#routes) this.host.detachProxy(id);
    this.#routes.clear();
    this.host.forgetLink(this);
    this.#resolveClosed(reason);
  }

  #send(frame: Frame): void {
    const current = this.#carriers.at(-1);
    if (!current) throw new Error("Link has no carrier");
    current.carrier.send(frame);
  }

  #addCarrier(carrier: Carrier): void {
    const state: CarrierState = { carrier, leftByPeer: false };
    // Hold this carrier's frames until the peer has left the one before it.
    const previous = this.#carriers.at(-1);
    if (previous && !previous.leftByPeer) this.#held.set(carrier, []);
    this.#carriers.push(state);
    carrier.onclose = (reason) => this.#carrierLeft(state, reason ?? "closed");
    carrier.onmessage = (data) => this.#receive(state, data as Frame);
  }

  #receive(state: CarrierState, frame: Frame): void {
    const held = this.#held.get(state.carrier);
    if (held) {
      this.heldFrames++;
      held.push(frame);
      return;
    }
    this.#handle(state, frame);
  }

  #handle(state: CarrierState, frame: Frame): void {
    switch (frame.k) {
      case "hello":
        if (!this.remoteHub) {
          this.remoteHub = frame.hub;
          this.dialer ??= frame.dialer ?? null;
          this.attach(frame.hub);
          this.#resolveReady(frame.hub);
        }
        return;
      case "switch":
        this.#carrierLeft(state);
        return;
      case "m": {
        const message = frame.m;
        const from = message.address?.fm;
        if (from && from !== System && from !== this.host.id) this.attach(from);
        void this.host.deliver(message).catch((error) =>
          console.error("[stageforge] link delivery failed:", error)
        );
        return;
      }
    }
  }

  /**
   * The peer sent its last frame on `state`: a switch marker (`closeReason` undefined) or the
   * carrier closed.
   */
  #carrierLeft(state: CarrierState, closeReason?: string): void {
    const index = this.#carriers.indexOf(state);
    if (index < 0) return;
    const alreadyLeft = state.leftByPeer;
    state.leftByPeer = true;
    if (index === this.#carriers.length - 1) {
      // The carrier we still send on. A switch marker here means the peer already moved to a
      // carrier we are about to adopt (its marker can beat our side of the negotiation); adopt()
      // retires this one. Only a close with no marker first means the link is down.
      if (closeReason !== undefined && !alreadyLeft) {
        this.close(`carrier closed: ${closeReason}`);
      }
      return;
    }
    if (!alreadyLeft) this.#retire();
  }

  /** Close every leading carrier the peer has left, releasing what the next one held. */
  #retire(): void {
    while (this.#carriers.length > 1 && this.#carriers[0].leftByPeer) {
      const old = this.#carriers.shift()!;
      old.carrier.onclose = null;
      old.carrier.onmessage = null;
      old.carrier.close("link switched");
      const next = this.#carriers[0];
      const held = this.#held.get(next.carrier) ?? [];
      this.#held.delete(next.carrier);
      for (const frame of held) this.#handle(next, frame);
    }
  }
}

/** Worker-shaped route for one remote actor: posts into the link. */
class LinkRoute extends EventTarget implements Worker {
  onmessage: ((this: Worker, ev: MessageEvent) => unknown) | null = null;
  onerror: ((this: Worker, ev: ErrorEvent) => unknown) | null = null;
  onmessageerror: ((this: Worker, ev: MessageEvent) => unknown) | null = null;
  constructor(
    private readonly link: PeerLink,
    private readonly hubId: ActorId,
  ) {
    super();
  }
  postMessage(raw: unknown): void {
    // Hub replies are posted as `{target, ...}`; the far hub routes by `address`.
    const message = raw as Message & { target?: ActorId };
    // `System` means this hub only locally; across a link the hub is known by its id, so a
    // reply to a hub-originated request comes back here instead of to the far hub.
    if (message.address?.fm === System) {
      this.link.post({
        ...message,
        address: { ...message.address, fm: this.hubId },
      });
      return;
    }
    if (!message.address && message.target) {
      const { target, ...rest } = message;
      this.link.post({
        ...rest,
        address: { fm: this.hubId, to: target },
      } as Message);
      return;
    }
    this.link.post(message);
  }
  /** Detaching a route never closes the link; other routes share it. */
  terminate(): void {}
}

/** Adapt an open (or opening) WebSocket to a link carrier: JSON text frames, BigInts kept. */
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
