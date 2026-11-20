/**
 * Negotiated transports between actors.
 *
 * Two actors that can already message each other (a local Worker, an IPC child, a remote actor
 * found through a topic) use those ordinary messages to agree on a second, direct connection:
 * a MessagePort between threads, a WebSocket to another host or a browser, a WebTransport
 * session, a Unix socket. Negotiation never discovers peers; that is what topics are for.
 *
 * A `Transport` is that connection: `transport.connection` is the kind's own object, used with
 * its own API. Stageforge's message layer is optional on top, for kinds that can carry it:
 *
 * ```ts
 * Transport.accept("rdp.input", (transport) => {
 *   messages(transport).onmessage = (event) => inject(event);
 * });
 * const transport = await Transport.open(peer, { purpose: "rdp.input" });
 * messages(transport).send({ x: 10, y: 20 });
 * ```
 *
 * Kinds are modules, registered per actor like worker wrappers are per hub
 * (`registerTransportKind`). `messageport` is registered by default; `websocket`, `webtransport`
 * (`transports/`) and application kinds are registered by the actors that use them.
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
 */
import { PostMan } from "./PostMan.ts";
import { type ActorId, resolveActorId } from "./types.ts";
import { messagePortTransport } from "./transports/messagePort.ts";
import {
  type ListenResult,
  type Reach,
  reachCovers,
  type KindConnection,
  type TransportFrame,
  type TransportKind,
  type TransportParams,
} from "./transports/shared.ts";
export * from "./transports/shared.ts";
export { messagePortTransport };
export { webSocketTransport, type WebSocketTransportOptions } from "./transports/webSocket.ts";
export {
  certificateHash,
  type WebTransportCertificate,
  webTransportTransport,
  type WebTransportTransportOptions,
} from "./transports/webTransport.ts";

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

// ---------------------------------------------------------------------------------------------
// Transports

export type TransportInfo = {
  id: string;
  kind: string;
  purpose: string;
  peer: ActorId;
  role: "initiator" | "responder";
  params: TransportParams;
};

/** One end of a negotiated connection between two actors. */
export class Transport {
  /** Handle transports opened towards this actor for `purpose`. Returns an unregister function. */
  static accept(purpose: string, handler: AcceptHandler): () => void {
    acceptors.set(purpose, handler);
    return () => {
      if (acceptors.get(purpose) === handler) acceptors.delete(purpose);
    };
  }

  /** Negotiate a transport to `peer` over the existing actor route. */
  static async open(
    peerRef: ActorId | string | object,
    options: OpenOptions,
  ): Promise<Transport> {
    const peer = resolveActorId(peerRef);
    const endpoint = actorEndpoint;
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
    const info: TransportInfo = {
      id: offer.id,
      kind: answer.kind,
      purpose: offer.purpose,
      peer,
      role: "initiator",
      params: offer.params,
    };
    if (answer.listener === "responder") {
      let connection: KindConnection;
      try {
        connection = await kind.connect(answer.descriptor, offer.params);
      } catch (error) {
        void post(peer, "TRANSPORTCANCEL", { id: offer.id }).catch(() => {});
        throw error;
      }
      return track(new Transport(info, connection));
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
    return track(new Transport(info, await listening.connection));
  }

  /** Resolves with the reason once the connection has ended, from either side. */
  readonly closed: Promise<string | undefined>;
  #isClosed = false;

  constructor(
    readonly info: TransportInfo,
    private readonly kindConnection: KindConnection,
  ) {
    this.closed = kindConnection.closed.then((reason) => {
      this.#isClosed = true;
      openTransports.delete(this);
      return reason;
    });
  }

  get id(): string {
    return this.info.id;
  }
  get kind(): string {
    return this.info.kind;
  }
  get peer(): ActorId {
    return this.info.peer;
  }
  get isClosed(): boolean {
    return this.#isClosed;
  }

  /** The kind's own connection object (MessagePort, WebSocket, ...), to use with its API. */
  get connection(): unknown {
    return this.kindConnection.connection;
  }

  /** End the connection. Over the message layer, prefer `messages(transport).close(reason)`. */
  close(reason?: string): void {
    if (this.#isClosed) return;
    this.#isClosed = true;
    openTransports.delete(this);
    this.kindConnection.close(reason);
  }

  /** @internal The kind's frame link, for the message layer. */
  frames(): ReturnType<NonNullable<KindConnection["frames"]>> | null {
    return this.kindConnection.frames?.() ?? null;
  }
}

const openTransports = new Set<Transport>();

function track(transport: Transport): Transport {
  openTransports.add(transport);
  return transport;
}

/** Close every transport this actor holds. Runs on actor shutdown. */
export function closeAllTransports(reason = "actor shutdown"): void {
  for (const transport of [...openTransports]) transport.close(reason);
}

export function listTransports(): TransportInfo[] {
  return [...openTransports].map((transport) => ({ ...transport.info }));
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
};

type AcceptHandler = (transport: Transport) => void | Promise<void>;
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
type TransportEndpoint = {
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
    listening.connection.then(
      (connection) => deliver(pending, connection),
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
  const connection = await pending.kind.connect(
    payload.descriptor,
    pending.offer.params,
  );
  deliver(pending, connection);
  return true;
}

export function handleTransportCancel(payload: { id: string }): true {
  const pending = pendingResponders.get(payload.id);
  pendingResponders.delete(payload.id);
  pending?.listening?.cancel();
  return true;
}

function deliver(pending: PendingResponder, connection: KindConnection): void {
  pendingResponders.delete(pending.offer.id);
  const transport = track(
    new Transport({
      id: pending.offer.id,
      kind: pending.kind.kind,
      purpose: pending.offer.purpose,
      peer: pending.offer.from,
      role: "responder",
      params: pending.offer.params,
    }, connection),
  );
  const accept = acceptors.get(pending.offer.purpose);
  if (!accept) {
    transport.close(
      `No transport acceptor for purpose "${pending.offer.purpose}"`,
    );
    return;
  }
  Promise.resolve(accept(transport)).catch((error) => {
    console.error(
      `[stageforge] transport acceptor "${pending.offer.purpose}" failed:`,
      error,
    );
    transport.close("acceptor failed");
  });
}

// ---------------------------------------------------------------------------------------------
// Message layer

/** Stageforge's message layer over a transport: values in order, buffering, close reasons. */
export class TransportMessages {
  #onmessage: ((data: unknown) => void) | null = null;
  #pending: unknown[] = [];
  #onclose: ((reason?: string) => void) | null = null;
  readonly closed: Promise<string | undefined>;
  #resolveClosed!: (reason: string | undefined) => void;
  #isClosed = false;

  constructor(
    readonly transport: Transport,
    private readonly link: NonNullable<ReturnType<Transport["frames"]>>,
  ) {
    this.closed = new Promise((resolve) => this.#resolveClosed = resolve);
    link.onframe = (frame: TransportFrame) => {
      if (frame.t === "c") {
        this.#finish(frame.r);
        transport.close(frame.r);
        return;
      }
      if (this.#onmessage) this.#onmessage(frame.d);
      else this.#pending.push(frame.d);
    };
    void transport.closed.then((reason) => this.#finish(reason ?? "transport closed"));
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

  /** Called once with the reason the other side gave, or why the connection ended. */
  get onclose(): ((reason?: string) => void) | null {
    return this.#onclose;
  }
  set onclose(handler: ((reason?: string) => void) | null) {
    this.#onclose = handler;
  }

  get isClosed(): boolean {
    return this.#isClosed;
  }

  send(data: unknown, transfer?: Transferable[]): void {
    if (this.#isClosed) throw new Error(`Transport ${this.transport.id} is closed`);
    this.link.send({ t: "d", d: data }, transfer);
  }

  /** Tell the other side why, then end the connection. */
  close(reason?: string): void {
    if (this.#isClosed) return;
    try {
      this.link.send({ t: "c", r: reason });
    } catch {
      // The connection is already gone; closing locally is all that is left.
    }
    this.#finish(reason);
    // After the close frame is on its way.
    queueMicrotask(() => this.transport.close(reason));
  }

  #finish(reason: string | undefined): void {
    if (this.#isClosed) return;
    this.#isClosed = true;
    this.#onclose?.(reason);
    this.#resolveClosed(reason);
  }
}

const messageLayers = new WeakMap<Transport, TransportMessages>();

/**
 * The message layer for `transport`, created on first use. Both ends must use it. Throws for a
 * kind whose connection cannot carry it.
 */
export function messages(transport: Transport): TransportMessages {
  let layer = messageLayers.get(transport);
  if (layer) return layer;
  const link = transport.frames();
  if (!link) {
    throw new Error(`Transport kind ${transport.kind} has no message layer; use its connection`);
  }
  layer = new TransportMessages(transport, link);
  messageLayers.set(transport, layer);
  return layer;
}
