/**
 * Negotiated transports between actors.
 *
 * Two actors that can already message each other (a local Worker, an IPC child, a remote proxy)
 * use those ordinary messages to agree on a second, direct channel: a MessagePort between
 * threads, a WebSocket to another host or a browser, and later Unix sockets, WebTransport or
 * iroh. Negotiation never discovers peers; that is what topics are for.
 *
 * ```ts
 * Transport.accept("rdp.input", (channel) => { channel.onmessage = (event) => inject(event) });
 * const channel = await Transport.open(peer, { purpose: "rdp.input" });
 * channel.send({ x: 10, y: 20 });
 * ```
 *
 * Protocol, all as ordinary actor messages from initiator I to responder R:
 *
 * 1. I → R `TRANSPORTOFFER {id, from, purpose, params, locality, kinds}` (awaits a reply).
 *    `kinds` lists, in I's preference order, how far I could listen and connect with each kind.
 * 2. R picks the first kind both sides can use for their locality relation and replies
 *    `{kind, listener}`. If R listens, the reply carries the descriptor and I connects.
 * 3. If I listens instead, I sends `TRANSPORTCONNECT {id, descriptor}` (which may transfer
 *    objects, such as a MessagePort, that a reply cannot), and R connects.
 * 4. If I fails after R started listening, I sends `TRANSPORTCANCEL {id}`.
 *
 * Kinds only move frames. The channel layer adds data/close framing, buffering until the
 * receiver sets `onmessage`, and closing every channel when the actor shuts down.
 */
import { PostMan } from "./PostMan.ts";
import { type ActorId, resolveActorId } from "./types.ts";
import { messagePortTransport } from "./transports/messagePort.ts";
import { webSocketTransport } from "./transports/webSocket.ts";
import {
  type ListenResult,
  type Reach,
  reachCovers,
  type TransportKind,
  type TransportLink,
  type TransportParams,
} from "./transports/shared.ts";
export * from "./transports/shared.ts";
export { messagePortTransport, webSocketTransport };

/** Where an actor runs. `process` is unique per OS process (or per browser worker). */
export type Locality = {
  runtime: "deno" | "browser" | "other";
  host: string | null;
  process: string;
};

export function relation(a: Locality, b: Locality): Reach {
  if (a.process === b.process) return "process";
  if (a.host !== null && a.host === b.host) return "host";
  return "network";
}

let cachedLocality: Locality | null = null;
export function localLocality(): Locality {
  if (cachedLocality) return cachedLocality;
  const deno = (globalThis as { Deno?: typeof Deno }).Deno;
  if (deno?.pid !== undefined) {
    let host: string | null = null;
    try {
      host = deno.hostname();
    } catch {
      // No --allow-sys: treat every peer as another host.
    }
    // Workers of one process share the pid. A random boot id guards against pid reuse.
    const boot = processBootId();
    cachedLocality = {
      runtime: "deno",
      host,
      process: `${host ?? "?"}:${deno.pid}:${boot}`,
    };
  } else if (
    typeof (globalThis as { document?: unknown }).document !== "undefined" ||
    typeof (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope !==
      "undefined"
  ) {
    cachedLocality = {
      runtime: "browser",
      host: null,
      process: `browser:${crypto.randomUUID()}`,
    };
  } else {
    cachedLocality = {
      runtime: "other",
      host: null,
      process: `other:${crypto.randomUUID()}`,
    };
  }
  return cachedLocality;
}

/**
 * Same value in every worker of one process, so it needs no coordination: the process start time
 * (field 22 of /proc/<pid>/stat) where the platform exposes it, else "0" (pid alone).
 */
function processBootId(): string {
  try {
    const stat = Deno.readTextFileSync(`/proc/${Deno.pid}/stat`);
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? "0";
  } catch {
    return "0";
  }
}

const kinds = new Map<string, TransportKind>();

/** Add or replace a transport kind for this actor. Later registrations win. */
export function registerTransportKind(kind: TransportKind): void {
  kinds.set(kind.kind, kind);
}

export function transportKinds(): string[] {
  return [...kinds.keys()];
}

registerTransportKind(messagePortTransport());
registerTransportKind(webSocketTransport());

// ---------------------------------------------------------------------------------------------
// Channels

export type ChannelInfo = {
  id: string;
  kind: string;
  purpose: string;
  peer: ActorId;
  role: "initiator" | "responder";
  params: TransportParams;
};

/** One end of a negotiated transport. */
export class Channel {
  readonly closed: Promise<string | undefined>;
  #onmessage: ((data: unknown) => void) | null = null;
  #pending: unknown[] = [];
  #isClosed = false;
  #resolveClosed!: (reason: string | undefined) => void;
  onclose: ((reason?: string) => void) | null = null;

  constructor(
    readonly info: ChannelInfo,
    private readonly link: TransportLink,
  ) {
    this.closed = new Promise((resolve) => this.#resolveClosed = resolve);
    link.onframe = (frame) => {
      if (frame.t === "c") {
        this.#finish(frame.r);
        return;
      }
      if (this.#onmessage) this.#onmessage(frame.d);
      else this.#pending.push(frame.d);
    };
    link.onclose = (reason) => this.#finish(reason ?? "transport closed");
  }

  get id(): string {
    return this.info.id;
  }
  get peer(): ActorId {
    return this.info.peer;
  }
  get isClosed(): boolean {
    return this.#isClosed;
  }

  /** Receives each message. Messages that arrived before it was set are delivered first. */
  get onmessage(): ((data: unknown) => void) | null {
    return this.#onmessage;
  }
  set onmessage(handler: ((data: unknown) => void) | null) {
    this.#onmessage = handler;
    if (!handler) return;
    for (const data of this.#pending.splice(0)) handler(data);
  }

  send(data: unknown, transfer?: Transferable[]): void {
    if (this.#isClosed) throw new Error(`Channel ${this.info.id} is closed`);
    this.link.send({ t: "d", d: data }, transfer);
  }

  close(reason?: string): void {
    if (this.#isClosed) return;
    try {
      this.link.send({ t: "c", r: reason });
    } catch {
      // The link is already gone; closing locally is all that is left.
    }
    this.#finish(reason, true);
  }

  #finish(reason: string | undefined, local = false): void {
    if (this.#isClosed) return;
    this.#isClosed = true;
    openChannels.delete(this);
    if (local) queueMicrotask(() => this.link.close());
    else this.link.close();
    this.onclose?.(reason);
    this.#resolveClosed(reason);
  }
}

const openChannels = new Set<Channel>();

function track(channel: Channel): Channel {
  openChannels.add(channel);
  return channel;
}

/** Close every channel this actor holds. Runs on actor shutdown. */
export function closeAllChannels(reason = "actor shutdown"): void {
  for (const channel of [...openChannels]) channel.close(reason);
}

export function listChannels(): ChannelInfo[] {
  return [...openChannels].map((channel) => ({ ...channel.info }));
}

// ---------------------------------------------------------------------------------------------
// Negotiation

type KindOffer = { kind: string; listen: Reach | null; connect: Reach | null };

export type TransportOffer = {
  id: string;
  from: ActorId;
  purpose: string;
  params: TransportParams;
  locality: Locality;
  kinds: KindOffer[];
};

export type TransportAnswer = {
  kind: string;
  listener: "initiator" | "responder";
  descriptor?: unknown;
};

export type OpenOptions = {
  purpose: string;
  /** Kinds in preference order. Default: every registered kind, in registration order. */
  kinds?: string[];
  params?: TransportParams;
  /** Negotiate as this endpoint instead of the current actor. */
  endpoint?: TransportEndpoint;
};

type AcceptHandler = (channel: Channel) => void | Promise<void>;
const acceptors = new Map<string, AcceptHandler>();

type PendingResponder = {
  offer: TransportOffer;
  kind: TransportKind;
  listening?: ListenResult;
};
const pendingResponders = new Map<string, PendingResponder>();

/**
 * Who negotiates: an actor (the default, through PostMan) or a PostalService hub, which
 * negotiates hub-to-hub links under its own hub id.
 */
export type TransportEndpoint = {
  id(): ActorId;
  post<T>(
    target: ActorId,
    type: string,
    payload: unknown,
    transfer?: Transferable[],
  ): Promise<T>;
};

const actorEndpoint: TransportEndpoint = {
  id() {
    const state = (PostMan as unknown as { state?: { id?: ActorId } }).state;
    if (!state?.id) throw new Error("Transport requires an initialized actor");
    return state.id;
  },
  post<T>(
    target: ActorId,
    type: string,
    payload: unknown,
    transfer?: Transferable[],
  ) {
    return PostMan.PostMessage(
      {
        target,
        type,
        payload,
        ...(transfer?.length ? { transfer } : {}),
      } as never,
      true,
    ) as Promise<T>;
  },
};

export const Transport = {
  /** Handle channels opened towards this actor for `purpose`. Returns an unregister function. */
  accept(purpose: string, handler: AcceptHandler): () => void {
    acceptors.set(purpose, handler);
    return () => {
      if (acceptors.get(purpose) === handler) acceptors.delete(purpose);
    };
  },

  /** Negotiate a channel to `peer` over the existing actor route. */
  async open(
    peerRef: ActorId | string | object,
    options: OpenOptions,
  ): Promise<Channel> {
    const peer = resolveActorId(peerRef);
    const endpoint = options.endpoint ?? actorEndpoint;
    const post = endpoint.post.bind(endpoint);
    const preferred = options.kinds ?? transportKinds();
    const offered: KindOffer[] = [];
    for (const name of preferred) {
      const kind = kinds.get(name);
      if (!kind) continue;
      offered.push({
        kind: name,
        listen: kind.listenReach(),
        connect: kind.connectReach(),
      });
    }
    if (offered.length === 0) {
      throw new Error("No usable transport kinds registered");
    }
    const offer: TransportOffer = {
      id: crypto.randomUUID(),
      from: endpoint.id(),
      purpose: options.purpose,
      params: options.params ?? {},
      locality: localLocality(),
      kinds: offered,
    };
    const answer = await post<TransportAnswer>(peer, "TRANSPORTOFFER", offer);
    const kind = kinds.get(answer.kind);
    if (!kind) {
      throw new Error(`Peer chose unknown transport kind ${answer.kind}`);
    }
    const info: ChannelInfo = {
      id: offer.id,
      kind: answer.kind,
      purpose: offer.purpose,
      peer,
      role: "initiator",
      params: offer.params,
    };
    if (answer.listener === "responder") {
      let link: TransportLink;
      try {
        link = await kind.connect(answer.descriptor, offer.params);
      } catch (error) {
        void post(peer, "TRANSPORTCANCEL", { id: offer.id }).catch(() => {});
        throw error;
      }
      return track(new Channel(info, link));
    }
    const listening = await kind.listen(offer.params);
    try {
      await post(peer, "TRANSPORTCONNECT", {
        id: offer.id,
        descriptor: listening.descriptor,
      }, listening.transfer);
    } catch (error) {
      listening.cancel();
      throw error;
    }
    return track(new Channel(info, await listening.link));
  },
};

/** Responder side of `TRANSPORTOFFER`. */
export async function handleTransportOffer(
  offer: TransportOffer,
): Promise<TransportAnswer> {
  const accept = acceptors.get(offer.purpose);
  if (!accept) {
    throw new Error(`No transport acceptor for purpose "${offer.purpose}"`);
  }
  const need = relation(localLocality(), offer.locality);
  for (const theirs of offer.kinds) {
    const kind = kinds.get(theirs.kind);
    if (!kind) continue;
    const responderCanListen = reachCovers(kind.listenReach(), need) &&
      reachCovers(theirs.connect, need);
    const initiatorCanListen = reachCovers(theirs.listen, need) &&
      reachCovers(kind.connectReach(), need);
    const order = kind.preferListener === "responder"
      ? [responderCanListen && "responder", initiatorCanListen && "initiator"]
      : [initiatorCanListen && "initiator", responderCanListen && "responder"];
    const listener = order.find((value): value is "initiator" | "responder" =>
      !!value
    );
    if (!listener) continue;
    const pending: PendingResponder = { offer, kind };
    pendingResponders.set(offer.id, pending);
    if (listener === "initiator") return { kind: kind.kind, listener };
    const listening = await kind.listen(offer.params);
    pending.listening = listening;
    listening.link.then(
      (link) => deliver(pending, link),
      () => pendingResponders.delete(offer.id),
    );
    return { kind: kind.kind, listener, descriptor: listening.descriptor };
  }
  throw new Error(
    `No common transport for "${offer.purpose}" across ${need} (offered ${
      offer.kinds.map((k) => k.kind).join(", ")
    }; have ${transportKinds().join(", ")})`,
  );
}

/** Responder side of `TRANSPORTCONNECT`: the initiator listens, we connect. */
export async function handleTransportConnect(
  payload: { id: string; descriptor: unknown },
): Promise<true> {
  const pending = pendingResponders.get(payload.id);
  if (!pending) throw new Error(`Unknown transport negotiation ${payload.id}`);
  const link = await pending.kind.connect(
    payload.descriptor,
    pending.offer.params,
  );
  deliver(pending, link);
  return true;
}

export function handleTransportCancel(payload: { id: string }): true {
  const pending = pendingResponders.get(payload.id);
  pendingResponders.delete(payload.id);
  pending?.listening?.cancel();
  return true;
}

function deliver(pending: PendingResponder, link: TransportLink): void {
  pendingResponders.delete(pending.offer.id);
  const channel = track(
    new Channel({
      id: pending.offer.id,
      kind: pending.kind.kind,
      purpose: pending.offer.purpose,
      peer: pending.offer.from,
      role: "responder",
      params: pending.offer.params,
    }, link),
  );
  const accept = acceptors.get(pending.offer.purpose);
  if (!accept) {
    channel.close(
      `No transport acceptor for purpose "${pending.offer.purpose}"`,
    );
    return;
  }
  Promise.resolve(accept(channel)).catch((error) => {
    console.error(
      `[stageforge] transport acceptor "${pending.offer.purpose}" failed:`,
      error,
    );
    channel.close("acceptor failed");
  });
}
