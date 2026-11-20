/** Types shared by the transport core and its kinds; no imports, so kinds can extend it. */

/** How far apart two endpoints are. Ordered: a kind that reaches "host" also reaches "process". */
export type Reach = "process" | "host" | "network";
const REACH_ORDER: Record<Reach, number> = { process: 0, host: 1, network: 2 };

export function reachCovers(available: Reach | null, needed: Reach): boolean {
  return available !== null && REACH_ORDER[available] >= REACH_ORDER[needed];
}

/** A frame-carrying link established by a kind. The channel layer owns the framing. */
export interface TransportLink {
  send(frame: TransportFrame, transfer?: Transferable[]): void;
  onframe: ((frame: TransportFrame) => void) | null;
  /** Called once when the link ends for any reason other than our own `close()`. */
  onclose: ((reason?: string) => void) | null;
  close(): void;
}

/** Buffers frames that arrive before the channel layer attaches. */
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

export type TransportFrame =
  | { t: "d"; d: unknown }
  | { t: "c"; r?: string };

export type TransportParams = Readonly<Record<string, unknown>>;

export type ListenResult = {
  /** Serializable description the other side connects with. */
  descriptor: unknown;
  /** Objects inside `descriptor` that must be transferred rather than cloned. */
  transfer?: Transferable[];
  link: Promise<TransportLink>;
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
  connect(descriptor: unknown, params: TransportParams): Promise<TransportLink>;
}
