/**
 * The interface between the transport core and its kinds. No imports, so a kind can live in any
 * module (stageforge's own, or an application's) and register itself like a worker wrapper.
 */

/** How far apart two endpoints are. Ordered: a kind that reaches "host" also reaches "process". */
export type Reach = "process" | "host" | "network";
const REACH_ORDER: Record<Reach, number> = { process: 0, host: 1, network: 2 };

export function reachCovers(available: Reach | null, needed: Reach): boolean {
  return available !== null && REACH_ORDER[available] >= REACH_ORDER[needed];
}

/** A frame of stageforge's message layer (`messages(transport)`): data, or close with a reason. */
export type TransportFrame =
  | { t: "d"; d: unknown }
  | { t: "c"; r?: string };

/** How a kind carries message-layer frames over its connection, if it can. */
export interface FrameLink {
  send(frame: TransportFrame, transfer?: Transferable[]): void;
  /** Set by the message layer; frames that arrive before it is set are kept. */
  onframe: ((frame: TransportFrame) => void) | null;
}

/** Buffers frames that arrive before the message layer attaches. */
export class FrameSink {
  #onframe: ((frame: TransportFrame) => void) | null = null;
  #queue: TransportFrame[] = [];
  get onframe(): ((frame: TransportFrame) => void) | null {
    return this.#onframe;
  }
  set onframe(handler: ((frame: TransportFrame) => void) | null) {
    this.#onframe = handler;
    if (handler) { for (const frame of this.#queue.splice(0)) handler(frame); }
  }
  protected deliver(frame: TransportFrame): void {
    if (this.#onframe) this.#onframe(frame);
    else this.#queue.push(frame);
  }
}

/** What a kind hands back: its own connection object and how it ends. */
export interface KindConnection<C = unknown> {
  /** The native object: a MessagePort, a WebSocket, a WebTransport session, a socket. */
  readonly connection: C;
  /** Resolves when the connection ends, from either side, as far as the kind can tell. */
  readonly closed: Promise<string | undefined>;
  close(reason?: string): void;
  /** Present when stageforge's message layer can run over this connection. */
  frames?(): FrameLink;
}

export type TransportParams = Readonly<Record<string, unknown>>;

export type ListenResult = {
  /** Serializable description the other side connects with. */
  descriptor: unknown;
  /** Objects inside `descriptor` that must be transferred rather than cloned. */
  transfer?: Transferable[];
  connection: Promise<KindConnection>;
  cancel(): void;
};

export interface TransportKind {
  readonly kind: string;
  /** Widest relation this side can accept connections from, or null if it cannot listen. */
  listenReach(): Reach | null;
  /** Widest relation this side can connect across, or null if it cannot connect. */
  connectReach(): Reach | null;
  /**
   * Which side listens when both could. "initiator" for kinds whose descriptor must be
   * transferred (a reply cannot transfer), "responder" otherwise.
   */
  readonly preferListener: "initiator" | "responder";
  listen(params: TransportParams): Promise<ListenResult>;
  connect(descriptor: unknown, params: TransportParams): Promise<KindConnection>;
}

/** A promise with its resolver, for a kind's `closed`. */
export function closedSignal(): {
  closed: Promise<string | undefined>;
  end(reason?: string): void;
} {
  let end!: (reason?: string) => void;
  let done = false;
  const closed = new Promise<string | undefined>((resolve) => {
    end = (reason) => {
      if (done) return;
      done = true;
      resolve(reason);
    };
  });
  return { closed, end };
}
