/**
 * State that several actors have the same of (experimental).
 *
 * One actor, the owner, has the real state. The others have a copy that follows it, and ask the
 * owner to change it. Put it in the actor's state and say who owns it; `PostMan` does the rest:
 *
 * ```ts
 * const shared = sharedState({ points: 0 }, {
 *   actions: { addPoint: (state) => ({ points: state.points + 1 }) },
 * });
 * new PostMan(actorState({ name: "score", shared }), {
 *   START: ({ owner }: { owner: ActorId | null }) => shared.start({ owner }), // null: this one.
 * });
 * shared.do.addPoint();
 * ```
 *
 * Actor messages may get lost, so this confirms and resends. The two directions differ:
 *
 * - **Copy → owner, every change counts.** A copy numbers its changes and sends them until they are
 *   confirmed; the owner applies them in order, each once. What a copy shows is the owner's last
 *   state with its own unconfirmed changes applied on top.
 * - **Owner → copies, only the newest counts.** The owner sends the whole state, until each copy has
 *   confirmed the newest version. Joining, a dropout and a hot reload are all a copy that is behind.
 *
 * One person at a time can have a field to themselves ({@link SharedState.hold}): what others do to it
 * is refused until it is released, or its holder is gone.
 *
 * {@link SharedState.live} is a faster lane for values that change every frame: sent once, never
 * confirmed, and made a normal change when it stops. Events are sent once and are no state at all.
 *
 * Nothing here knows about actors but {@link SharedPort}, which a test replaces with a bad network.
 */
import type { ActorId } from "./types.ts";

export type Json =
  | null
  | boolean
  | number
  | string
  | readonly Json[]
  | { readonly [key: string]: Json | undefined };

/** Someone who has the state open. */
export type SharedPerson = {
  /** The actor's address: another one each time it is started. */
  id: ActorId;
  /** What it calls itself; for showing, not a proof of who it is. */
  name: string;
  owner: boolean;
  me: boolean;
};

export type SharedChange<S, Action> = {
  keys: (keyof S)[];
  change: Partial<S>;
  /** The action that makes this change; null for `set`, `live` and `release`. */
  action: Action | null;
  /** They want these fields for themselves; `change` is empty. */
  hold: boolean;
  /** The state before it. */
  state: Readonly<S>;
};

// deno-lint-ignore ban-types
export type SharedStateOptions<S, A = {}, E = {}> = {
  /**
   * Changes that depend on what the state was: return the fields to change. They run on the side that
   * asks and again at the owner, so they must only use what they are given.
   */
  actions?: {
    [K in keyof A]: (state: Readonly<S>, input: A[K], who: SharedPerson) => Partial<S>;
  };
  /** Things that happen: run once for everyone, may get lost, and nobody who joins later gets them. */
  events?: { [K in keyof E]: (data: E[K], who: SharedPerson) => void };
  /** Whether `who` may make a change; anything goes by default. The owner's answer counts. */
  allow?: (change: SharedChange<S, keyof A>, who: SharedPerson) => boolean;
};

/** Whether {@link SharedState.hold} got the fields, and if not, who has them. */
export type SharedHold = { ok: true } | { ok: false; holder: SharedPerson | null };

type Call<I> = unknown extends I ? () => void : (input: I) => void;
/** False when it is refused here already: not allowed, or someone else holds a field it changes. */
type Ask<I> = unknown extends I ? () => boolean : (input: I) => boolean;

/** How it reaches other actors, and the time. */
export type SharedPort = {
  id(): ActorId;
  /** May lose it. */
  post(to: ActorId, message: SharedMessage): void;
  /** Milliseconds; the owner's is everyone's clock. */
  now(): number;
  later(ms: number, run: () => void): () => void;
  warn(text: string): void;
};

type Op =
  & { seq: number }
  & (
    | { do: "set"; change: Record<string, Json> }
    | { do: "action"; action: string; input: Json | undefined }
    | { do: "hold"; keys: string[] }
    /** `change` is made too, if they still have the fields. */
    | { do: "release"; keys: string[]; change: Record<string, Json> }
  );
type Unnumbered = Op extends infer O ? O extends unknown ? Omit<O, "seq"> : never : never;
/** Who has a field. `live`: only for as long as they move it. */
type Lock = { id: ActorId; name: string; live?: true };
type Locks = Record<string, Lock>;
/** What an op does: `locks` when that changes who holds what. */
type Done = { change: Record<string, Json>; locks?: Locks };
type Refused = { why: string; holder?: Lock };
/** `held`: someone else had it, which is no mistake. */
type Refusal = { seq: number; why: string; held?: true };

/** @internal The wire protocol; `key` is the name of the field in the actor's state. */
export type SharedMessage =
  & { key: string }
  & (
    /** From a copy: what it has. Also "I am still here". */
    | {
      kind: "have";
      run: number | null;
      version: number;
      name: string;
      session: string;
      done: number;
      at: number;
    }
    /** From a copy: all its unconfirmed changes, oldest first. `live`: its live updates so far. */
    | { kind: "do"; run: number; name: string; session: string; ops: Op[]; live: number }
    /** From the owner. Without `body` the copy has the version already. */
    | {
      kind: "state";
      run: number;
      version: number;
      session: string | null;
      /** The copy's changes up to this one are in the state, or refused. */
      done: number;
      refused?: Refusal[];
      now: number;
      /** `at` of the last "have", and how long ago that came. */
      echo?: { at: number; held: number };
      body?: {
        state: Record<string, Json>;
        people: { id: ActorId; name: string }[];
        locks: Locks;
        live: number;
      };
    }
    | {
      kind: "live";
      run: number;
      session: string | null;
      count: number;
      change: Record<string, Json>;
    }
    | { kind: "event"; name: string; data?: Json; by?: { id: ActorId; name: string } }
    /** From a copy: it leaves. From the owner: it stops. */
    | { kind: "bye" }
  );

/** Without `key`, which all have. */
type Unkeyed = SharedMessage extends infer M ? M extends unknown ? Omit<M, "key"> : never : never;

type Peer = {
  name: string;
  heardAt: number;
  /** The version it has confirmed. */
  have: number;
  sent: number;
  sentAt: number;
  retryMs: number;
  session: string | null;
  echo: { at: number; came: number } | null;
};
type Handled = { done: number; live: number; refused: Refusal[] };

/** @internal Kept over a hot reload. */
export type SharedSnapshot = {
  owner: ActorId | null;
  name: string;
  run: number | null;
  version: number;
  state: Record<string, Json>;
  live: number;
  people: { id: ActorId; name: string }[];
  locks: Locks;
  peers: [ActorId, { name: string; have: number; session: string | null }][];
  handled: [string, Handled][];
  session: string;
  seq: number;
  liveCount: number;
  ops: Op[];
  offset: number;
};

/** The state as JSON. */
export const SHARED_STATE_LIMIT = 64 * 1024;
/** What `set` changes goes out at most this often; an action at once. */
const SEND_EVERY_MS = 50;
const RETRY_MS = 250;
const RETRY_MAX_MS = 2000;
const HAVE_EVERY_MS = 3000;
/** Without a word for this long someone is gone. */
const GONE_MS = 10_000;
/** A copy that stops calling `live` makes its last value a change; the owner does if it vanished. */
const LIVE_QUIET_MS = 300;
const LIVE_LOST_MS = 1000;
/** Someone who holds a field says this often that they are there, and loses it after this long. */
const HOLD_EVERY_MS = 400;
const HOLD_LOST_MS = 1500;
/** A snapshot is followed by a shutdown; if not, go on. */
const FROZEN_MS = 10_000;
const MAX_OPS_PER_MESSAGE = 64;
const MAX_SESSIONS = 1000;
const ECHOES = 8;

function isJson(value: unknown): value is Json {
  switch (typeof value) {
    case "string":
    case "boolean":
      return true;
    case "number":
      return Number.isFinite(value);
    case "object": {
      if (value === null) return true;
      if (Array.isArray(value)) return value.every(isJson);
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== null && prototype !== Object.prototype) return false;
      return Object.values(value).every((entry) => entry === undefined || isJson(entry));
    }
    default:
      return false;
  }
}
const copyOf = <T>(value: T): T => value === undefined ? value : JSON.parse(JSON.stringify(value));
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
const cleanName = (name: unknown) =>
  typeof name === "string" && name.trim() ? name.trim().slice(0, 64) : "Someone";

/** {@link sharedState} makes one. */
// deno-lint-ignore ban-types
export class SharedState<S extends Record<string, Json>, A = {}, E = {}> {
  /** Runs one of the actions. */
  readonly do: { readonly [K in keyof A]: Ask<A[K]> };
  /** Tells everyone that something happened. */
  readonly send: { readonly [K in keyof E]: Call<E[K]> };

  #key = "";
  #port: SharedPort | null = null;
  #role: "idle" | "owner" | "copy" = "idle";
  #owner: ActorId | null = null;
  #name = "Someone";
  #cancelTimer: (() => void) | null = null;
  #frozen = false;
  readonly #listeners = new Set<(state: Readonly<S>) => void>();

  // Both. A copy's `state` is what the owner last said.
  #run: number | null = null;
  #version = -1;
  #state: Record<string, Json>;
  /** By field. */
  #locks: Locks = {};
  /** Live updates in `#state`, counted by the owner. */
  #live = 0;
  #people: { id: ActorId; name: string }[] = [];

  // The owner.
  readonly #peers = new Map<ActorId, Peer>();
  /** By a copy's session: what has been done of what it asked. */
  readonly #handled = new Map<string, Handled>();
  /** When a live update came that is in no version yet. */
  #liveAt: number | null = null;
  /** When a field that is held by moving it last moved. */
  readonly #movedAt = new Map<string, number>();
  /** The last version that anything but a `set` made. */
  #urgent = 0;

  // A copy.
  #session = crypto.randomUUID() as string;
  #seq = 0;
  #done = 0;
  #ops: Op[] = [];
  #sentSeq = 0;
  #doAt = -Infinity;
  #doRetryMs = RETRY_MS;
  #haveAt = -Infinity;
  #haveRetryMs = RETRY_MS;
  #heardAt = -Infinity;
  #connected = false;
  #overlay: Record<string, Json> = {};
  #overlayAt: number | null = null;
  #liveCount = 0;
  #echoes: { trip: number; offset: number }[] = [];
  #offset = 0;
  #waiting: { op: Op; resolve: () => void }[] = [];

  #view: S | null = null;
  #locksView: Locks = {};
  readonly #holders = new Map<string, SharedPerson>();
  #peopleView: readonly SharedPerson[] | null = null;
  #whenReady: (() => void)[] = [];

  constructor(
    readonly initial: S,
    private readonly options: SharedStateOptions<S, A, E> = {},
  ) {
    if (!isJson(initial)) throw new Error("shared state must be plain JSON");
    this.#state = copyOf(initial);
    this.do = Object.fromEntries(
      Object.keys(options.actions ?? {}).map((name) => [
        name,
        (input?: Json) =>
          this.#change({ do: "action", action: name, input: this.#clean(input) }) === null,
      ]),
    ) as typeof this.do;
    this.send = Object.fromEntries(
      Object.keys(options.events ?? {}).map((name) => [
        name,
        (data?: Json) => this.#emit(name, this.#clean(data)),
      ]),
    ) as typeof this.send;
  }

  /** The state now. The same object until something changes. */
  get(): Readonly<S> {
    if (!this.#view) {
      const { state, locks } = this.#replay();
      this.#view = state;
      if (!same(this.#locksView, locks)) this.#holders.clear();
      this.#locksView = locks;
    }
    return this.#view;
  }

  /** Changes some fields. False when it is refused here already, for example as someone holds one. */
  set(change: Partial<S>): boolean {
    return this.#change({
      do: "set",
      change: this.#clean(change as Json) as Record<string, Json>,
    }) === null;
  }

  /**
   * Shows a change to everyone at once, for what moves every frame. Only the newest arrives for
   * sure, once this is not called for a moment. End it with a `set`, `release` or an action to have
   * that now. Whoever moves a field holds it until then, so two people do not pull it to and fro.
   * False when someone else holds it.
   */
  live(change: Partial<S>): boolean {
    const clean = this.#clean(change as Json) as Record<string, Json>;
    if (this.#frozen || !this.ready) return false;
    const me = this.#me();
    if (this.#refusal(clean, null, this.get(), this.#locksView, me)) {
      this.#dropOverlay(clean);
      return false;
    }
    if (this.#role === "owner") {
      this.#applyLive(clean, me);
      return true;
    }
    Object.assign(this.#overlay, clean);
    this.#overlayAt = this.#port!.now();
    this.#post(this.#owner!, {
      kind: "live",
      run: this.#run!,
      session: this.#session,
      count: ++this.#liveCount,
      change: clean,
    });
    this.#changed();
    this.#plan();
    return true;
  }

  /**
   * Tries to have fields for oneself: all of them, or none. While they are held, whatever anyone else
   * does to them is refused, the owner included.
   *
   * ```ts
   * const got = await shared.hold("volume");
   * if (!got.ok) return tell(`${got.holder?.name} has it`);
   * ```
   *
   * It lasts until {@link release}, a hot reload of one's own, or 1.5 s without a word from here.
   */
  async hold(...keys: (keyof S & string)[]): Promise<SharedHold> {
    if (this.#role === "idle") return { ok: false, holder: null };
    const refused = this.#change({ do: "hold", keys });
    if (!refused) await this.settled();
    const me = this.#port!.id();
    const missed = refused ? keys : keys.filter((key) => this.#locks[key]?.id !== me);
    if (missed.length === 0) return { ok: true };
    const holder = refused ? refused.holder : missed.map((key) => this.#locks[key]).find(Boolean);
    return { ok: false, holder: holder ? this.#person(holder) : null };
  }

  /**
   * Lets go of fields: by name, with the last value, or `{ volume: 0.7 }` with a final one, which
   * arrives for sure. Does nothing to fields that are not (or no longer) held here.
   */
  release(what: (keyof S & string) | (keyof S & string)[] | Partial<S>): void {
    const names = typeof what === "string" ? [what] : Array.isArray(what) ? what : null;
    const change = names
      ? Object.fromEntries(
        names.filter((key) => Object.hasOwn(this.#overlay, key))
          .map((key) => [key, this.#overlay[key]!]),
      )
      : this.#clean(what as Json) as Record<string, Json>;
    this.#change({ do: "release", keys: names ?? Object.keys(change), change });
  }

  /** Who holds a field, or null. The same object until that changes. */
  holder(key: keyof S & string): SharedPerson | null {
    const lock = this.#locksView[key];
    if (!lock) return null;
    let holder = this.#holders.get(key);
    if (!holder) this.#holders.set(key, holder = this.#person(lock));
    return holder;
  }

  /** Calls `listener` after each change of the state, the people or the connection. */
  subscribe(listener: (state: Readonly<S>) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  /** Who has it, the owner first. The same array until someone comes or goes. */
  get people(): readonly SharedPerson[] {
    return this.#peopleView ??= this.#people.map((person) => this.#person(person));
  }
  get me(): SharedPerson {
    return this.#me();
  }
  get isOwner(): boolean {
    return this.#role === "owner";
  }
  /** Whether it has the owner's state, not only the initial one. */
  get ready(): boolean {
    return this.#role !== "idle" && this.#run !== null;
  }
  /** False while a copy does not hear from the owner; its changes wait. */
  get connected(): boolean {
    return this.#role === "owner" || this.#connected;
  }
  /** Resolves once `ready`. */
  whenReady(): Promise<void> {
    if (this.ready) return Promise.resolve();
    return new Promise((resolve) => this.#whenReady.push(resolve));
  }
  /** Resolves once the owner has answered every change made here so far, whichever way. */
  settled(): Promise<void> {
    const op = this.#ops.at(-1);
    if (!op) return Promise.resolve();
    return new Promise((resolve) => this.#waiting.push({ op, resolve }));
  }

  /** The owner's clock (ms since 1970), within some tens of milliseconds the same for everyone. */
  now(): number {
    return (this.#port?.now() ?? Date.now()) + (this.#role === "copy" ? this.#offset : 0);
  }

  /** Begins to share: as the owner (`owner` null), or as a copy of the one `owner` has. */
  start({ owner, name }: { owner: ActorId | null; name?: string }): void {
    const port = this.#port;
    if (!port) throw new Error("put the shared state in the actor's state: actorState({ shared })");
    if (name !== undefined) this.#name = cleanName(name);
    const next = owner === port.id() ? null : owner;
    if (this.#role !== "idle" && next === this.#owner) return;
    if (this.#role !== "idle") this.stop();
    this.#owner = next;
    if (next === null) {
      this.#role = "owner";
      this.#run = this.#newRun();
      this.#version = this.#urgent = 0;
      this.#people = [{ id: port.id(), name: this.#name }];
    } else {
      this.#role = "copy";
      this.#run = null;
      this.#version = -1;
    }
    this.#begin();
  }

  /** Leaves, or ends it as the owner. What it has stays readable. */
  stop(): void {
    if (this.#role === "idle") return;
    // Frozen: it is being replaced, and the next version goes on.
    if (!this.#frozen) {
      if (this.#role === "copy") this.#post(this.#owner!, { kind: "bye" });
      else for (const id of this.#peers.keys()) this.#post(id, { kind: "bye" });
    }
    this.#cancelTimer?.();
    this.#cancelTimer = null;
    this.#state = { ...this.get() } as Record<string, Json>;
    this.#role = "idle";
    this.#owner = null;
    this.#connected = false;
    this.#peers.clear();
    this.#handled.clear();
    this.#locks = {};
    this.#movedAt.clear();
    this.#liveAt = null;
    this.#ops = [];
    this.#overlay = {};
    this.#overlayAt = null;
    this.#echoes = [];
    this.#offset = 0;
    this.#haveRetryMs = RETRY_MS;
    this.#haveAt = -Infinity;
    this.#newSession();
    this.#settle();
  }

  // What `PostMan` calls.

  /** @internal */
  attach(key: string, port: SharedPort): void {
    if (this.#port) throw new Error(`shared state "${key}" is in two actors`);
    this.#key = key;
    this.#port = port;
  }

  /** @internal What the next version of this actor goes on from; this one does nothing more. */
  snapshot(): SharedSnapshot | null {
    if (this.#role === "idle") return null;
    // A change confirmed after this would be lost with this version. Its sender sends it again.
    this.#frozen = true;
    this.#cancelTimer?.();
    this.#cancelTimer = this.#port!.later(FROZEN_MS, () => {
      this.#frozen = false;
      this.#tick();
    });
    return structuredClone({
      owner: this.#owner,
      name: this.#name,
      run: this.#run,
      version: this.#version,
      state: this.#state,
      live: this.#live,
      people: this.#people,
      locks: this.#locks,
      peers: [...this.#peers].map(([id, { name, have, session }]) => [id, { name, have, session }]),
      handled: [...this.#handled],
      session: this.#session,
      seq: this.#seq,
      liveCount: this.#liveCount,
      ops: this.#ops,
      offset: this.#offset,
    }) as SharedSnapshot;
  }

  /** @internal */
  restore(kept: SharedSnapshot): void {
    const port = this.#port!;
    const now = port.now();
    this.#owner = kept.owner;
    this.#name = kept.name;
    this.#role = kept.owner === null ? "owner" : "copy";
    this.#run = kept.run;
    this.#version = kept.version;
    this.#state = this.#known(kept.state);
    this.#live = kept.live;
    this.#people = kept.people;
    this.#locks = this.#only(kept.locks);
    const me = port.id();
    if (this.#role === "owner") {
      for (const [id, peer] of kept.peers) {
        this.#peers.set(id, { ...newPeer(peer.name, now), have: peer.have, session: peer.session });
      }
      for (const [session, handled] of kept.handled) this.#handled.set(session, handled);
      for (const key of Object.keys(this.#locks)) this.#movedAt.set(key, now);
      // The hand that held something was in the version before.
      this.#locks = without(this.#locks, (lock) => lock.id === me);
      // This version may have other fields.
      this.#version++;
    } else {
      this.#session = kept.session;
      // They may have been sent, so nothing is added to them.
      this.#seq = this.#sentSeq = kept.seq;
      this.#liveCount = kept.liveCount;
      this.#ops = kept.ops;
      this.#done = kept.ops.length > 0 ? kept.ops[0]!.seq - 1 : kept.seq;
      this.#offset = kept.offset;
      const { locks } = this.#replay();
      const mine = Object.keys(locks).filter((key) => locks[key]!.id === me);
      if (mine.length > 0) {
        this.#ops.push({ seq: ++this.#seq, do: "release", keys: mine, change: {} });
      }
    }
    this.#begin();
  }

  /** @internal */
  receive(from: ActorId, message: SharedMessage): void {
    if (this.#frozen || !message) return;
    if (this.#role === "owner") this.#fromCopy(from, message);
    else if (this.#role === "copy" && from === this.#owner) this.#fromOwner(message);
  }

  #begin(): void {
    this.#changed();
    if (this.ready) this.#becameReady();
    this.#tick();
  }

  #becameReady(): void {
    for (const resolve of this.#whenReady.splice(0)) resolve();
  }

  #newRun(): number {
    return Math.floor(this.#port!.now()) * 1000 + Math.floor(Math.random() * 1000);
  }

  #newSession(): void {
    this.#session = crypto.randomUUID();
    this.#sentSeq = this.#done = this.#liveCount = 0;
    this.#ops.forEach((op, i) => op.seq = i + 1);
    this.#seq = this.#ops.length;
  }

  #post(to: ActorId, message: Unkeyed): void {
    this.#port!.post(to, { ...message, key: this.#key } as SharedMessage);
  }

  #clean<T extends Json | undefined>(value: T): T {
    if (value !== undefined && !isJson(value)) {
      throw new Error("only plain JSON can be shared: no functions, class instances or NaN");
    }
    return copyOf(value);
  }

  /** The fields this version of the code has. */
  #known(state: Record<string, Json>): Record<string, Json> {
    const known = copyOf(this.initial) as Record<string, Json>;
    for (const key of Object.keys(known)) if (Object.hasOwn(state, key)) known[key] = state[key]!;
    return known;
  }
  #only(locks: Locks): Locks {
    return Object.fromEntries(
      Object.entries(locks).filter(([key]) => Object.hasOwn(this.initial, key)),
    );
  }

  #person({ id, name }: { id: ActorId; name: string }): SharedPerson {
    const me = this.#port?.id();
    return { id, name, owner: id === (this.#owner ?? me), me: id === me };
  }
  #me(): SharedPerson {
    return this.#person({ id: this.#port?.id() ?? "" as ActorId, name: this.#name });
  }

  #changed(): void {
    const before = this.#view;
    this.#view = null;
    this.#peopleView = null;
    const state = this.get();
    if (before && same(before, state)) this.#view = before;
    for (const listener of [...this.#listeners]) {
      try {
        listener(this.#view!);
      } catch (error) {
        this.#warn(`a listener failed: ${messageOf(error)}`);
      }
    }
  }
  #warn(text: string): void {
    this.#port?.warn(`${this.#key}: ${text}`);
  }

  // Changes.

  /** The owner's state, with this copy's own changes on top. */
  #replay(): { state: S; locks: Locks } {
    const state = { ...this.#state };
    let locks = this.#locks;
    const me = this.#me();
    for (const op of this.#ops) {
      const result = this.#resolve(op, state as S, locks, me);
      if ("why" in result) continue;
      Object.assign(state, result.change);
      locks = result.locks ?? locks;
    }
    const moving = Object.keys(this.#overlay);
    // Someone else turned out to have it.
    if (moving.some((key) => locks[key] && locks[key]!.id !== me.id)) {
      this.#overlay = Object.fromEntries(
        Object.entries(this.#overlay).filter(([key]) => (locks[key] ?? me).id === me.id),
      );
      if (Object.keys(this.#overlay).length === 0) this.#overlayAt = null;
    }
    return {
      state: Object.assign(state, this.#overlay) as S,
      locks: this.#lockMoving(Object.keys(this.#overlay), locks, me) ?? locks,
    };
  }

  /** `keys` that nobody holds are `who`'s for as long as they move. */
  #lockMoving(keys: string[], locks: Locks, { id, name }: SharedPerson): Locks | undefined {
    const free = keys.filter((key) => !locks[key]);
    if (free.length === 0) return undefined;
    return {
      ...locks,
      ...Object.fromEntries(free.map((key) => [key, { id, name, live: true as const }])),
    };
  }

  /** What `op` does to `state` and `locks`, or why it may not. */
  #resolve(op: Unnumbered, state: Readonly<S>, locks: Locks, who: SharedPerson): Done | Refused {
    switch (op.do) {
      case "hold": {
        const refused = this.#refusal({}, null, state, locks, who, op.keys);
        if (refused) return refused;
        const { id, name } = who;
        const held = Object.fromEntries(op.keys.map((key) => [key, { id, name }]));
        return { change: {}, locks: { ...locks, ...held } };
      }
      case "release": {
        const mine = op.keys.filter((key) => locks[key]?.id === who.id);
        const rest = without(locks, (_, key) => mine.includes(key));
        const change = Object.fromEntries(
          Object.entries(op.change).filter(([key]) => mine.includes(key)),
        );
        // It is let go in any case.
        const refused = this.#refusal(change, null, state, locks, who);
        return { change: refused ? {} : copyOf(change), locks: rest };
      }
      case "set":
      case "action": {
        let change: unknown;
        const action = op.do === "action" ? op.action : null;
        if (op.do === "set") change = op.change;
        else {
          const actions = this.options.actions as
            | Record<string, (state: Readonly<S>, input: unknown, who: SharedPerson) => unknown>
            | undefined;
          if (!actions || !Object.hasOwn(actions, op.action)) {
            return { why: `no action ${op.action}` };
          }
          try {
            change = actions[op.action]!(state, op.input, who) ?? {};
          } catch (error) {
            return { why: `${op.action} failed: ${messageOf(error)}` };
          }
        }
        const refused = this.#refusal(change, action, state, locks, who);
        if (refused) return refused;
        // What was held by moving it is put down with this.
        const done = Object.keys(change as object).filter((key) => locks[key]?.live);
        return {
          change: copyOf(change) as Record<string, Json>,
          ...(done.length ? { locks: without(locks, (_, key) => done.includes(key)) } : {}),
        };
      }
      default:
        return { why: "unknown change" };
    }
  }

  #refusal(
    change: unknown,
    action: string | null,
    state: Readonly<S>,
    locks: Locks,
    who: SharedPerson,
    hold?: string[],
  ): Refused | null {
    if (!change || typeof change !== "object" || Array.isArray(change) || !isJson(change)) {
      return { why: "not plain JSON" };
    }
    const keys = hold ?? Object.keys(change);
    const unknown = keys.find((key) => !Object.hasOwn(this.initial, key));
    if (unknown !== undefined) return { why: `no field ${unknown}` };
    const held = keys.find((key) => locks[key] && locks[key]!.id !== who.id);
    if (held !== undefined) {
      return { why: `${locks[held]!.name} holds ${held}`, holder: locks[held]! };
    }
    try {
      const allowed = this.options.allow?.({
        keys,
        change: change as Partial<S>,
        action: action as keyof A | null,
        hold: hold !== undefined,
        state,
      }, who);
      if (allowed === false) return { why: `not allowed: ${action ?? keys.join(", ")}` };
    } catch (error) {
      return { why: `allow failed: ${messageOf(error)}` };
    }
    if (JSON.stringify({ ...state, ...change }).length > SHARED_STATE_LIMIT) {
      return { why: `the state would be larger than ${SHARED_STATE_LIMIT / 1024} KB` };
    }
    return null;
  }

  /** Null when it was accepted here, though the owner may still refuse it. */
  #change(op: Unnumbered): Refused | null {
    if (this.#frozen) return { why: "being replaced" };
    const result = this.#resolve(op, this.get(), this.#locksView, this.#me());
    if ("why" in result) {
      // That someone has it is an answer, not a mistake.
      if (!result.holder) this.#warn(result.why);
      return result;
    }
    if (this.#role !== "copy") {
      this.#apply(result, op.do !== "set");
      this.#tick();
      return null;
    }
    this.#dropOverlay(result.change, false);
    if (op.do === "release") {
      this.#dropOverlay(Object.fromEntries(op.keys.map((key) => [key, null])), false);
    }
    const last = this.#ops.at(-1);
    // Not sent yet: one change to many fields, or the newest of many values, is one.
    if (last && last.seq > this.#sentSeq && last.do === "set" && op.do === "set") {
      Object.assign(last.change, op.change);
    } else {
      this.#ops.push({ ...op, seq: ++this.#seq });
    }
    this.#changed();
    this.#tick();
    return null;
  }

  #dropOverlay(change: Record<string, Json>, tell = true): void {
    let dropped = false;
    for (const key of Object.keys(change)) {
      if (!Object.hasOwn(this.#overlay, key)) continue;
      delete this.#overlay[key];
      dropped = true;
    }
    if (dropped && Object.keys(this.#overlay).length === 0) this.#overlayAt = null;
    if (dropped && tell) this.#changed();
  }

  /** The owner, or nobody yet. */
  #apply({ change, locks }: Done, urgent: boolean): void {
    const news = Object.entries(change).filter(([key, value]) =>
      // A live value is here already, and not known to have arrived anywhere else.
      this.#liveAt !== null || !same(this.#state[key], value)
    );
    const relocked = locks !== undefined && !same(this.#locks, locks);
    if (news.length === 0 && !relocked) return;
    this.#state = { ...this.#state, ...Object.fromEntries(news) };
    if (relocked) this.#locks = locks;
    if (this.#role === "owner") this.#nextVersion();
    if (urgent || relocked) this.#urgent = this.#version;
    this.#changed();
  }

  /** What is in the state now, live updates too, is sent until everyone has it. */
  #nextVersion(): void {
    this.#version++;
    this.#liveAt = null;
  }

  // The owner.

  #peer(id: ActorId, name: string, session: string): Peer {
    const clean = cleanName(name);
    let peer = this.#peers.get(id);
    if (!peer) this.#peers.set(id, peer = newPeer(clean, this.#port!.now()));
    if (!this.#people.some((person) => person.id === id && person.name === clean)) {
      peer.name = clean;
      this.#listPeople();
    }
    peer.session = session;
    return peer;
  }

  #listPeople(): void {
    this.#people = [
      { id: this.#port!.id(), name: this.#name },
      ...[...this.#peers].map(([id, { name }]) => ({ id, name })),
    ];
    this.#nextVersion();
    this.#changed();
  }

  #handledOf(session: string): Handled {
    let handled = this.#handled.get(session);
    if (!handled) {
      this.#handled.set(session, handled = { done: 0, live: 0, refused: [] });
      if (this.#handled.size > MAX_SESSIONS) {
        this.#handled.delete(this.#handled.keys().next().value!);
      }
    }
    return handled;
  }

  #fromCopy(from: ActorId, message: SharedMessage): void {
    const now = this.#port!.now();
    const known = this.#peers.get(from);
    if (known) known.heardAt = now;
    switch (message.kind) {
      case "have": {
        const peer = this.#peer(from, message.name, message.session);
        peer.have = message.run === this.#run ? message.version : -1;
        peer.echo = { at: message.at, came: now };
        const handled = this.#handled.get(message.session);
        if (handled) handled.refused = handled.refused.filter(({ seq }) => seq > message.done);
        if (peer.have >= this.#version) this.#sendState(from, peer);
        break;
      }
      case "do": {
        const peer = this.#peer(from, message.name, message.session);
        if (message.run !== this.#run) {
          peer.have = -1;
          break;
        }
        const handled = this.#handledOf(message.session);
        for (const op of message.ops) {
          if (op.seq !== handled.done + 1) continue;
          handled.done = op.seq;
          const who = this.#person({ id: from, name: peer.name });
          const result = this.#resolve(op, this.get(), this.#locks, who);
          if ("why" in result) {
            const { why, holder } = result;
            handled.refused.push({ seq: op.seq, why, ...(holder ? { held: true } : {}) });
            if (!holder) this.#warn(`${peer.name}: ${why}`);
          } else this.#apply(result, op.do !== "set");
        }
        // Live updates sent before these changes must not undo them.
        handled.live = Math.max(handled.live, message.live);
        // Otherwise the newest state follows, and says so too.
        if (peer.have >= this.#version) this.#sendState(from, peer);
        break;
      }
      case "live": {
        if (!known || message.run !== this.#run || message.session === null) break;
        const handled = this.#handledOf(message.session);
        if (message.count <= handled.live) break;
        const who = this.#person({ id: from, name: known.name });
        handled.live = message.count;
        if (this.#refusal(message.change, null, this.get(), this.#locks, who)) break;
        this.#applyLive(message.change, who);
        break;
      }
      case "event": {
        if (!known || !this.#hasEvent(message.name)) break;
        const by = { id: from, name: known.name };
        this.#happened(message.name, message.data, by);
        this.#tellAll({ kind: "event", name: message.name, data: message.data, by }, from);
        break;
      }
      case "bye":
        if (this.#peers.delete(from)) this.#listPeople();
        break;
    }
    this.#tick();
  }

  #applyLive(change: Record<string, Json>, who: SharedPerson): void {
    this.#state = { ...this.#state, ...change };
    this.#live++;
    this.#liveAt = this.#port!.now();
    const keys = Object.keys(change);
    for (const key of keys) this.#movedAt.set(key, this.#liveAt);
    const locks = this.#lockMoving(keys, this.#locks, who);
    this.#tellAll(
      { kind: "live", run: this.#run!, session: null, count: this.#live, change },
      who.id,
    );
    if (locks) {
      this.#locks = locks;
      this.#nextVersion();
      this.#urgent = this.#version;
    }
    this.#changed();
    this.#tick();
  }

  #tellAll(message: Unkeyed, except: ActorId | null): void {
    for (const id of this.#peers.keys()) if (id !== except) this.#post(id, message);
  }

  #sendState(to: ActorId, peer: Peer, body = false): void {
    const now = this.#port!.now();
    const handled = peer.session === null ? undefined : this.#handled.get(peer.session);
    this.#post(to, {
      kind: "state",
      run: this.#run!,
      version: this.#version,
      session: peer.session,
      done: handled?.done ?? 0,
      ...(handled?.refused.length ? { refused: handled.refused } : {}),
      now,
      ...(peer.echo ? { echo: { at: peer.echo.at, held: now - peer.echo.came } } : {}),
      ...(body
        ? {
          body: {
            state: this.#state,
            people: this.#people,
            locks: this.#locks,
            live: this.#live,
          },
        }
        : {}),
    });
    peer.echo = null;
    if (!body) return;
    peer.retryMs = peer.sent < this.#version
      ? RETRY_MS
      : Math.min(RETRY_MAX_MS, peer.retryMs * 2);
    peer.sent = this.#version;
    peer.sentAt = now;
  }

  // A copy.

  #fromOwner(message: SharedMessage): void {
    const now = this.#port!.now();
    switch (message.kind) {
      case "state": {
        if (message.run !== this.#run) {
          // A late message of an earlier run, or an owner that began anew.
          if (this.#run !== null && this.#connected && message.run < this.#run) return;
          if (!message.body) return this.#sayHave();
          this.#newSession();
          this.#take(message);
        } else if (message.body && message.version > this.#version) this.#take(message);
        this.#heard(now);
        if (message.echo) this.#hearClock(message.now, message.echo, now);
        // `done` speaks of that version of the state.
        if (message.session === this.#session && this.#version >= message.version) {
          this.#confirmed(message.done, message.refused ?? []);
        }
        if (message.body) this.#sayHave();
        break;
      }
      case "live":
        if (message.run !== this.#run) return;
        this.#heard(now);
        if (message.count <= this.#live) break;
        this.#live = message.count;
        this.#state = { ...this.#state, ...message.change };
        this.#changed();
        break;
      case "event":
        if (!this.ready || !message.by || !this.#hasEvent(message.name)) return;
        this.#heard(now);
        this.#happened(message.name, message.data, message.by);
        break;
      case "bye":
        this.#connected = false;
        this.#changed();
        break;
    }
    this.#tick();
  }

  #take(message: SharedMessage & { kind: "state" }): void {
    const { state, people, locks, live } = message.body!;
    const first = this.#run === null;
    if (message.run !== this.#run) this.#live = 0;
    this.#run = message.run;
    this.#version = message.version;
    this.#state = { ...copyOf(this.initial), ...state };
    this.#people = people;
    this.#locks = locks;
    this.#live = Math.max(this.#live, live);
    if (message.session === this.#session) this.#confirmed(message.done, [], false);
    this.#changed();
    if (first) this.#becameReady();
  }

  #confirmed(done: number, refused: Refusal[], tell = true): void {
    for (const { seq, why, held } of refused) {
      if (seq > this.#done && !held) this.#warn(`refused: ${why}`);
    }
    if (done <= this.#done) return;
    this.#done = done;
    this.#ops = this.#ops.filter((op) => op.seq > done);
    this.#doRetryMs = RETRY_MS;
    if (tell) this.#changed();
    this.#settle();
  }

  #settle(): void {
    this.#waiting = this.#waiting.filter(({ op, resolve }) => {
      if (this.#ops.includes(op)) return true;
      resolve();
      return false;
    });
  }

  #heard(now: number): void {
    this.#heardAt = now;
    if (this.#connected) return;
    this.#connected = true;
    this.#haveRetryMs = RETRY_MS;
    this.#changed();
  }

  #hearClock(ownerNow: number, echo: { at: number; held: number }, now: number): void {
    const trip = now - echo.at - echo.held;
    if (!(trip >= 0 && trip < GONE_MS)) return;
    this.#echoes.push({ trip, offset: ownerNow + trip / 2 - now });
    if (this.#echoes.length > ECHOES) this.#echoes.shift();
    this.#offset = this.#echoes.reduce((best, echo) => echo.trip < best.trip ? echo : best).offset;
  }

  #sayHave(): void {
    const at = this.#port!.now();
    this.#haveAt = at;
    this.#post(this.#owner!, {
      kind: "have",
      run: this.#run,
      version: this.#version,
      name: this.#name,
      session: this.#session,
      done: this.#done,
      at,
    });
  }

  // Events.

  #hasEvent(name: string): boolean {
    return !!this.options.events && Object.hasOwn(this.options.events, name);
  }
  #happened(name: string, data: Json | undefined, by: { id: ActorId; name: string }): void {
    const events = this.options.events as
      | Record<string, (data: unknown, who: SharedPerson) => void>
      | undefined;
    try {
      events![name]!(data, this.#person(by));
    } catch (error) {
      this.#warn(`event ${name} failed: ${messageOf(error)}`);
    }
  }
  #emit(name: string, data: Json | undefined): void {
    if (data !== undefined && JSON.stringify(data).length > SHARED_STATE_LIMIT) {
      return this.#warn(`event ${name} is larger than ${SHARED_STATE_LIMIT / 1024} KB`);
    }
    const { id, name: by } = this.#me();
    this.#happened(name, data, { id, name: by });
    if (this.#frozen) return;
    if (this.#role === "copy") this.#post(this.#owner!, { kind: "event", name, data });
    else if (this.#role === "owner") {
      this.#tellAll({ kind: "event", name, data, by: { id, name: by } }, null);
    }
  }

  // Time.

  /** Does what is due, and plans the next time. */
  #tick(): void {
    if (this.#role === "idle" || this.#frozen) return;
    if (this.#role === "owner") this.#ownerTick(this.#port!.now());
    else this.#copyTick(this.#port!.now());
    this.#plan();
  }

  /** When a field that nothing is heard about is anyone's again. */
  #lockEnds(key: string): number {
    const { id, live } = this.#locks[key]!;
    const own = id === this.#port!.id();
    if (live) return (this.#movedAt.get(key) ?? 0) + (own ? LIVE_QUIET_MS : LIVE_LOST_MS);
    if (own) return Infinity;
    const peer = this.#peers.get(id);
    return peer ? peer.heardAt + HOLD_LOST_MS : 0;
  }

  #stateDue(peer: Peer): number {
    if (peer.have >= this.#version) return Infinity;
    if (peer.sent < this.#urgent) return peer.sentAt;
    return peer.sentAt + (peer.sent < this.#version ? SEND_EVERY_MS : peer.retryMs);
  }
  #ownerTick(now: number): void {
    let left = false;
    for (const [id, peer] of this.#peers) {
      if (now - peer.heardAt >= GONE_MS) left = this.#peers.delete(id) || left;
    }
    if (left) this.#listPeople();
    const over = Object.keys(this.#locks).filter((key) => this.#lockEnds(key) <= now);
    if (over.length > 0) {
      this.#apply({ change: {}, locks: without(this.#locks, (_, key) => over.includes(key)) }, true);
    }
    if (this.#liveAt !== null && now - this.#liveAt >= LIVE_LOST_MS) {
      this.#nextVersion();
    }
    for (const [id, peer] of this.#peers) {
      if (this.#stateDue(peer) <= now) this.#sendState(id, peer, true);
    }
  }

  #doDue(): number {
    if (this.#ops.length === 0 || this.#run === null) return Infinity;
    const last = this.#ops.at(-1)!;
    if (last.seq <= this.#sentSeq) return this.#doAt + this.#doRetryMs;
    return last.do === "set" ? this.#doAt + SEND_EVERY_MS : this.#doAt;
  }
  #haveDue(): number {
    if (!this.#connected) return this.#haveAt + this.#haveRetryMs;
    const me = this.#port!.id();
    const holds = Object.values(this.#locksView).some(({ id, live }) => id === me && !live);
    return this.#haveAt + (holds ? HOLD_EVERY_MS : HAVE_EVERY_MS);
  }
  #copyTick(now: number): void {
    if (this.#connected && now - this.#heardAt >= GONE_MS) {
      this.#connected = false;
      this.#changed();
    }
    if (this.#overlayAt !== null && now - this.#overlayAt >= LIVE_QUIET_MS) {
      const change = this.#overlay;
      const op = { do: "set" as const, change };
      const result = this.#resolve(op, this.get(), this.#locksView, this.#me());
      this.#overlay = {};
      this.#overlayAt = null;
      if (!("why" in result)) this.#ops.push({ ...op, seq: ++this.#seq });
      this.#changed();
    }
    if (this.#haveDue() <= now) {
      if (!this.#connected && this.#haveAt > 0) {
        this.#haveRetryMs = Math.min(RETRY_MAX_MS, this.#haveRetryMs * 2);
      }
      this.#sayHave();
    }
    if (this.#doDue() <= now) {
      const ops = this.#ops.slice(0, MAX_OPS_PER_MESSAGE);
      const news = ops.at(-1)!.seq > this.#sentSeq;
      this.#doRetryMs = news ? RETRY_MS : Math.min(RETRY_MAX_MS, this.#doRetryMs * 2);
      this.#sentSeq = Math.max(this.#sentSeq, ops.at(-1)!.seq);
      this.#doAt = now;
      this.#post(this.#owner!, {
        kind: "do",
        run: this.#run!,
        name: this.#name,
        session: this.#session,
        ops,
        live: this.#liveCount,
      });
    }
  }

  #plan(): void {
    if (this.#role === "idle" || this.#frozen) return;
    let next = Infinity;
    if (this.#role === "owner") {
      for (const peer of this.#peers.values()) {
        next = Math.min(next, this.#stateDue(peer), peer.heardAt + GONE_MS);
      }
      for (const key of Object.keys(this.#locks)) next = Math.min(next, this.#lockEnds(key));
      if (this.#liveAt !== null) next = Math.min(next, this.#liveAt + LIVE_LOST_MS);
    } else {
      next = Math.min(this.#haveDue(), this.#doDue());
      if (this.#connected) next = Math.min(next, this.#heardAt + GONE_MS);
      if (this.#overlayAt !== null) next = Math.min(next, this.#overlayAt + LIVE_QUIET_MS);
    }
    this.#cancelTimer?.();
    this.#cancelTimer = next === Infinity
      ? null
      : this.#port!.later(Math.max(1, next - this.#port!.now()), () => this.#tick());
  }
}

function without(locks: Locks, gone: (lock: Lock, key: string) => boolean): Locks {
  return Object.fromEntries(Object.entries(locks).filter(([key, lock]) => !gone(lock, key)));
}

function newPeer(name: string, now: number): Peer {
  return {
    name,
    heardAt: now,
    have: -1,
    sent: -1,
    sentAt: -Infinity,
    retryMs: RETRY_MS,
    session: null,
    echo: null,
  };
}

/** Makes a {@link SharedState}, which begins with `initial`. */
// deno-lint-ignore ban-types
export function sharedState<S extends Record<string, Json>, A = {}, E = {}>(
  initial: S,
  options?: SharedStateOptions<S, A, E>,
): SharedState<S, A, E> {
  return new SharedState(initial, options);
}
