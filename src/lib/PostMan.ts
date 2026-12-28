import { type ActorSource, isActorSource } from "./ActorSource.ts";
import {
  type ActorCreateOptions,
  type ActorId,
  ActorIdValue,
  type ActorRef,
  type BaseState,
  createActorId,
  createTopicName,
  type GenericActorFunctions,
  type Message,
  type MessageFrom,
  resolveActorId,
  type ReturnFrom,
  System,
  type tsfile,
} from "./types.ts";
import { type SharedMessage, SharedState } from "./SharedState.ts";
import type { ActorShutdownOptions } from "./ActorLifecycle.ts";
import { createDefaultActorFunctions } from "./DefaultActorFunctions.ts";
import { PostMessage, runFunctions } from "./shared.ts";
import {
  defaultTransportScope,
  postManTransportScope,
  type TransportScope,
} from "./Transport.ts";
import { getLogger } from "@logtape/logtape";

const postmanLog = getLogger(["stageforge", "postman"]);
const routeLog = getLogger(["stageforge", "route"]);

export function createActorRef<
  T extends GenericActorFunctions = GenericActorFunctions,
>(
  actorId: ActorId,
  sender?: PostMan,
): ActorRef<T> {
  const ref = {
    [ActorIdValue]: actorId,
    toString: () => actorId,
    valueOf: () => actorId,
    [Symbol.toPrimitive]: () => actorId,
  };
  Object.defineProperty(ref, ActorIdValue, {
    value: actorId,
    enumerable: false,
  });

  return new Proxy(ref, {
    get(target, prop, receiver) {
      if (prop === ActorIdValue) {
        return actorId;
      }
      if (
        prop === "toString" || prop === "valueOf" || prop === Symbol.toPrimitive
      ) {
        return () => actorId;
      }
      if (typeof prop !== "string") {
        return Reflect.get(target, prop, receiver);
      }
      if (prop === "then") {
        return undefined;
      }
      if (prop in target) {
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
      if (prop in String.prototype) {
        const value = Reflect.get(String.prototype, prop, actorId);
        return typeof value === "function" ? value.bind(actorId) : value;
      }
      return (payload: unknown = null) =>
        (sender ?? PostMan.defaultInstance).PostMessage({
          target: actorId,
          type: prop,
          payload,
        }, true);
    },
  }) as unknown as ActorRef<T>;
}

/** Alias matching stageforge 0.3.0's `createActorClient<T>`. */
export const createActorClient = createActorRef;

/**
 * How often an actor checks that its contacts are still there. A contact it has not heard from
 * for `quietMs` gets a `PING`; one that does not answer within `timeoutMs`, or that the hub
 * no longer routes, is removed from the addressbook through the actor's `REMOVECONTACT`.
 *
 * Contacts in this process are skipped unless `pingLocal` is set: the hub already reports their
 * stops and crashes, and a busy worker (a long GC pause) could miss the timeout.
 */
export type KeepaliveOptions = {
  quietMs: number;
  timeoutMs: number;
  checkMs: number;
  pingLocal?: boolean;
};

// deno-lint-ignore no-explicit-any
type AnySharedState = SharedState<any, any, any>;

class KeepaliveTimeout extends Error {}

export class PostMan {
  /** Keepalive timing for actors in this worker; `null` turns it off. Set before `new PostMan`. */
  static keepalive: KeepaliveOptions | null = {
    quietMs: 5 * 60_000,
    timeoutMs: 30_000,
    checkMs: 60_000,
  };
  private static primary: PostMan | undefined;
  private static instances = new Map<ActorId, PostMan>();
  static worker: Worker = self as unknown as Worker;

  static get defaultInstance(): PostMan {
    if (!this.primary) throw new Error("No default PostMan in this worker");
    return this.primary;
  }
  // Compatibility for integrations that inspect the default actor identity.
  static get state(): BaseState {
    return this.defaultInstance.state;
  }

  readonly state: BaseState;
  readonly functions: Record<string, (...args: any[]) => any>;
  /** @internal The shared states in {@link state} (`SharedState.ts`). */
  readonly shared: Map<string, AnySharedState>;
  readonly hosted: boolean;
  readonly transports: TransportScope;
  readonly ready: Promise<void>;
  private disposed = false;
  private initializing = false;
  /** When each contact was last heard from, for the keepalive. */
  private readonly lastHeard = new Map<ActorId, number>();
  private readonly pinging = new Set<ActorId>();
  /** The hub's answer to `WHERE` for each contact: local or remote does not change. */
  private readonly whereCache = new Map<ActorId, "local" | "remote">();
  private keepaliveTimer: ReturnType<typeof setInterval> | undefined;
  private readonly contactRemovedListeners = new Set<(contact: ActorId) => void>();
  /** Actors this one creates stop when it stops, unless `create` says `owned: false`. */
  ownsCreated = false;
  private readonly outgoing = {
    postMessage: (message: Message, transfer: Transferable[] = []) => {
      const local = PostMan.instances.get(message.address.to as ActorId);
      if (!local) {
        PostMan.worker.postMessage(message, transfer);
        return;
      }
      // Same-worker actors still use asynchronous, structured-clone message semantics.
      // In particular, a MessagePort must not make an unnecessary round trip over IPC.
      const cloned = structuredClone(message, { transfer });
      queueMicrotask(() => {
        void local.dispatch(cloned).catch((error) => {
          postmanLog.error("local dispatch error in {actor}: {error}", {
            actor: local.state.name,
            error,
          });
        });
      });
    },
  } as Worker;
  get worker(): Worker {
    return this.outgoing;
  }
  get id(): ActorId {
    return this.state.id;
  }

  constructor(
    actorState: Record<string, any> & BaseState,
    handlers: GenericActorFunctions,
  ) {
    this.state = actorState;
    this.hosted = !!PostMan.primary;
    this.transports = this.hosted
      ? postManTransportScope(this)
      : defaultTransportScope();
    this.shared = this.attachShared();
    this.functions = {
      ...createDefaultActorFunctions(this),
      ...handlers,
      ...(this.shared.size > 0
        ? {
          SHARED: (payload: SharedMessage, message: Message) =>
            this.shared.get(payload?.key)?.receive(message.address.fm as ActorId, payload),
        }
        : {}),
    };
    if (!this.hosted) {
      PostMan.primary = this;
      PostMan.worker.onmessage = (event: MessageEvent<Message>) => {
        const message = event.data;
        const actor = message.type.split(":")[0] === "INIT" &&
            message.address.to === "WORKER"
          ? PostMan.primary
          : PostMan.instances.get(message.address.to as ActorId);
        if (!actor) {
          postmanLog.error("no hosted route for {to}", { to: message.address.to });
          return;
        }
        void actor.dispatch(message).catch((error) => {
          postmanLog.error("unhandled dispatch error in {actor}: {error}", {
            actor: actor.state.name,
            error,
          });
        });
      };
      this.ready = this.initialized;
    } else {
      this.state.id = createActorId(
        `${this.state.name}@${crypto.randomUUID()}`,
      );
      PostMan.instances.set(this.id, this);
      this.ready = this.registerHosted();
    }
    PostMan.installWorkerErrorGuards(actorState.name);
    this.ready.then(() => this.startKeepalive(), () => {});
  }

  /** Each `sharedState` in the actor's state, by the name of its field. */
  private attachShared(): Map<string, AnySharedState> {
    const found = new Map<string, AnySharedState>();
    for (const [key, value] of Object.entries(this.state)) {
      if (!(value instanceof SharedState)) continue;
      value.attach(key, {
        id: () => this.id,
        post: (target, payload) => {
          this.PostMessage({ target, type: "SHARED", payload });
        },
        now: () => Date.now(),
        later: (ms, run) => {
          const timer = setTimeout(run, ms);
          if (typeof Deno !== "undefined") Deno.unrefTimer(timer as unknown as number);
          return () => clearTimeout(timer);
        },
        warn: (text) => postmanLog.warning("shared state {text}", { text, actorId: this.id }),
      });
      found.set(key, value);
    }
    return found;
  }

  private startKeepalive(): void {
    const options = PostMan.keepalive;
    if (!options || this.disposed || this.keepaliveTimer !== undefined) return;
    this.keepaliveTimer = setInterval(() => this.checkContacts(), options.checkMs);
    // The keepalive alone must not keep a worker or process alive.
    if (typeof Deno !== "undefined") Deno.unrefTimer(this.keepaliveTimer as unknown as number);
  }

  /** @internal Stops the keepalive; called when this actor shuts down or is disposed. */
  stopKeepalive(): void {
    if (this.keepaliveTimer !== undefined) clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = undefined;
  }

  private checkContacts(): void {
    const options = PostMan.keepalive;
    if (!options || this.disposed) return;
    const now = Date.now();
    for (const contact of [...this.state.addressBook]) {
      if (contact === this.id || this.pinging.has(contact)) continue;
      const heard = this.lastHeard.get(contact);
      if (heard === undefined) {
        // Start the clock the first time the keepalive sees a contact.
        this.lastHeard.set(contact, now);
        continue;
      }
      if (now - heard < options.quietMs) continue;
      this.pinging.add(contact);
      void this.keepaliveProbe(contact, options).then(async (alive) => {
        this.pinging.delete(contact);
        if (alive) {
          this.lastHeard.set(contact, Date.now());
          return;
        }
        if (this.disposed || !this.state.addressBook.has(contact)) return;
        postmanLog.info("contact {contact} stopped answering; removing it from {actorId}", {
          contact,
          actorId: this.id,
        });
        // Through the actor's own REMOVECONTACT, so its cleanup runs as for a real leave.
        try {
          await this.functions.REMOVECONTACT?.(contact, {
            address: { fm: this.id, to: this.id },
            type: "REMOVECONTACT",
            payload: contact,
          });
        } catch (error) {
          postmanLog.error("REMOVECONTACT failed on {actorId}: {error}", {
            actorId: this.id,
            error,
          });
        }
      });
    }
  }

  /** Pings `contact`, unless it is in this process and `pingLocal` is off (then true). */
  private async keepaliveProbe(contact: ActorId, options: KeepaliveOptions): Promise<boolean> {
    if (!options.pingLocal) {
      let where = this.whereCache.get(contact);
      if (where === undefined) {
        const answer = await this.PostMessage({
          target: System,
          type: "WHERE",
          payload: contact,
        }, true).catch(() => null) as "local" | "remote" | "unknown" | null;
        if (answer === "local" || answer === "remote") {
          where = answer;
          this.whereCache.set(contact, answer);
        }
      }
      if (where === "local") return true;
    }
    return await this.ping(contact, options.timeoutMs);
  }

  /** True if `contact` answered, even with an error: only silence or "not routed" means gone. */
  private async ping(contact: ActorId, timeoutMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.PostMessage({ target: contact, type: "PING", payload: null }, true),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new KeepaliveTimeout()), timeoutMs);
        }),
      ]);
      return true;
    } catch (error) {
      if (error instanceof KeepaliveTimeout) return false;
      const message = error instanceof Error ? error.message : String(error);
      return !message.includes(`actor ${contact} not found`);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Calls `listener` with each contact that leaves this actor's addressbook, after `REMOVECONTACT`
   * or the keepalive. For code that is not the actor's own handler table, such as code loaded into
   * it. Returns the function that removes the listener.
   */
  onContactRemoved(listener: (contact: ActorId) => void): () => void {
    this.contactRemovedListeners.add(listener);
    return () => this.contactRemovedListeners.delete(listener);
  }

  /**
   * @internal Removes contacts from the addressbook and runs `__CONTACTREMOVED__` for each one
   * that was there. The default `REMOVECONTACT` handler calls this.
   */
  async removeContacts(contacts: ActorId[]): Promise<void> {
    for (const contact of contacts) {
      if (typeof contact !== "string" || !contact) continue;
      this.lastHeard.delete(contact);
      this.whereCache.delete(contact);
      if (!this.state.addressBook.delete(contact)) continue;
      for (const listener of [...this.contactRemovedListeners]) {
        try {
          listener(contact);
        } catch (error) {
          postmanLog.error("contact-removed listener failed on {actorId}: {error}", {
            actorId: this.id,
            error,
          });
        }
      }
      try {
        await this.functions.__CONTACTREMOVED__?.(contact, this.id);
      } catch (error) {
        postmanLog.error("__CONTACTREMOVED__ failed on {actorId}: {error}", {
          actorId: this.id,
          error,
        });
      }
    }
  }

  private async registerHosted(): Promise<void> {
    let registered = false;
    try {
      const host = PostMan.defaultInstance;
      // Wait for the primary INIT before publishing an additional identity.
      await host.initialized;
      await host.PostMessage({
        target: System,
        type: "REGISTER_HOSTED",
        payload: { actorId: this.id },
      }, true);
      registered = true;
      await this.functions.__INIT__?.(null, this.id);
    } catch (error) {
      if (registered) {
        await PostMan.defaultInstance.shutdown(this.id, { bestEffort: true })
          .catch(() => {});
      }
      PostMan.instances.delete(this.id);
      this.disposed = true;
      throw error;
    }
  }

  private resolveInitialized!: () => void;
  private readonly initialized = new Promise<void>((resolve) =>
    this.resolveInitialized = resolve
  );

  private async dispatch(message: Message): Promise<void> {
    if (this.disposed) return;
    const from = message.address.fm as ActorId;
    if (this.state.addressBook.has(from)) this.lastHeard.set(from, Date.now());
    const init = message.type.split(":")[0] === "INIT";
    if (init) {
      if (this.hosted || this.initializing) {
        throw new Error("Actor is already initialized");
      }
      this.initializing = true;
    }
    await runFunctions(message, this.functions, this);
    if (init) {
      PostMan.instances.set(this.id, this);
      this.resolveInitialized();
    }
  }

  /** Dispose this identity through the hub; hosted identities never terminate their worker. */
  async dispose(options?: ActorShutdownOptions): Promise<void> {
    if (this.disposed) return;
    await this.ready;
    // The acknowledgement must return to an identity that survives disposal.
    await PostMan.defaultInstance.shutdown(this.id, options);
  }

  /** @internal Called by the hub after a hosted identity has shut down. */
  forgetHosted(actorId: ActorId): boolean {
    const actor = PostMan.instances.get(actorId);
    if (!actor?.hosted) return false;
    actor.stopKeepalive();
    actor.disposed = true;
    PostMan.instances.delete(actorId);
    return true;
  }

  /**
   * Keep one bad async continuation from taking the process down.
   *
   * Actors host long-lived native resources (OpenVR, raylib, capture helpers),
   * so a stray rejection anywhere in the worker used to kill every actor at
   * once. Log loudly and keep running instead.
   */
  private static errorGuardsInstalled = false;
  private static installWorkerErrorGuards(actorName: string): void {
    if (PostMan.errorGuardsInstalled) return;
    PostMan.errorGuardsInstalled = true;
    const scope = globalThis as unknown as {
      addEventListener?: (
        type: string,
        listener: (event: any) => void,
      ) => void;
    };
    scope.addEventListener?.("unhandledrejection", (event: any) => {
      event.preventDefault?.();
      postmanLog.error("unhandled rejection in actor {actor}: {reason}", {
        actor: actorName,
        reason: event?.reason,
      });
    });
    scope.addEventListener?.("error", (event: any) => {
      event.preventDefault?.();
      postmanLog.error("uncaught error in actor {actor}: {error}", {
        actor: actorName,
        error: event?.error ?? event?.message,
      });
    });
  }

  async create<T extends GenericActorFunctions = GenericActorFunctions>(
    actorname: tsfile | URL | ActorSource,
    base?: tsfile | URL,
    options?: ActorCreateOptions,
  ): Promise<ActorRef<T>> {
    //console.log("create", actorname)
    interface payload {
      actorname: tsfile | URL;
      source?: ActorSource;
      base?: tsfile | URL;
      worker?: string;
      owned?: boolean;
    }
    const source = isActorSource(actorname) ? actorname : null;
    // URL objects do not survive the copy to the hub.
    const payload: payload = {
      actorname: (source
        ? source.entry
        : actorname instanceof URL
        ? actorname.href
        : actorname) as tsfile,
      ...(source ? { source } : {}),
      ...(base ? { base: (base instanceof URL ? base.href : base) as tsfile } : {}),
      ...(options?.worker ? { worker: options.worker } : {}),
      ...((options?.owned ?? this.ownsCreated) ? { owned: true } : {}),
    };
    const result = await this.PostMessage({
      target: System,
      type: "CREATE",
      payload: payload,
    }, true) as ActorId;
    routeLog.trace("postman-create-result {actorname} -> {result}", {
      event: "postman-create-result",
      requester: this.state.id,
      actorname: payload.actorname,
      base,
      worker: options?.worker,
      result,
    });

    this.state.addressBook.add(result);
    return createActorRef<T>(result, this);
  }

  /**
   * Runs another version of a local actor under the same id (see `PostalService.replace`). Rejects
   * with the reason, the old version running again, when the new one does not start.
   */
  async replace(
    target: ActorId | ActorRef<any>,
    module: tsfile | URL | ActorSource,
  ): Promise<void> {
    await this.PostMessage({
      target: System,
      type: "REPLACE",
      payload: {
        actorId: resolveActorId(target),
        ...(isActorSource(module)
          ? { source: module }
          : { module: module instanceof URL ? module.href : module }),
      },
    }, true);
  }

  /** Shuts an actor down through the PostalService (see `PostalService.shutdown`). */
  async shutdown(
    target: ActorId | ActorRef<any>,
    options?: ActorShutdownOptions,
  ): Promise<void> {
    const actorId = resolveActorId(target);
    if (this.hosted && actorId === this.id) {
      return await PostMan.defaultInstance.shutdown(actorId, options);
    }
    await this.PostMessage({
      target: System,
      type: "SHUTDOWN_ACTOR",
      payload: { actorId, options },
    }, true);
    this.state.addressBook.delete(actorId);
  }

  /** The newest local actor named `name` (its id is `name@…`), or null. */
  async find(name: string): Promise<ActorId | null> {
    const found = await this.PostMessage({
      target: System,
      type: "FIND",
      payload: name,
    }, true) as ActorId[];
    return found.at(-1) ?? null;
  }

  setTopic(topic: string, options?: { key?: string }) {
    this.PostMessage({
      target: System,
      type: "TOPICUPDATE",
      payload: {
        delete: false,
        name: topic,
        ...(options?.key ? { key: options.key } : {}),
      },
    });
    this.state.topics.add(createTopicName(topic));
  }
  delTopic(topic: string) {
    this.PostMessage({
      target: System,
      type: "TOPICUPDATE",
      payload: {
        delete: true,
        name: topic,
      },
    });
    this.state.topics.delete(createTopicName(topic));
  }

  /** Wrap any known `ActorId` in a typed `ActorRef<T>` proxy (supports `.ADDCONTACT`, etc.). */
  client<T extends GenericActorFunctions = GenericActorFunctions>(
    actorId: ActorId,
  ): ActorRef<T> {
    return createActorRef<T>(resolveActorId(actorId), this);
  }

  PostMessage<
    T extends Record<string, (payload: any, ctx?: any) => any>,
  >(message: MessageFrom<T>, cb: true): Promise<ReturnFrom<T, typeof message>>;
  PostMessage<
    T extends Record<string, (payload: any, ctx?: any) => any>,
  >(message: MessageFrom<T>, cb?: false | undefined): void;
  // Implementation
  PostMessage<
    T extends Record<string, (payload: any, ctx?: any) => any>,
  >(message: MessageFrom<T>, cb?: boolean): any {
    if (this.disposed) throw new Error(`Actor ${this.id} is disposed`);
    if ("target" in message) {
      const target = message.target;
      message = {
        ...message,
        target: Array.isArray(target)
          ? target.map((item) => resolveActorId(item))
          : resolveActorId(target),
      };
      routeLog.trace("postman-resolve-target {type} -> {resolvedTarget}", {
        event: "postman-resolve-target",
        actor: this.state?.id,
        type: message.type,
        resolvedTarget: message.target,
      });
    }
    return PostMessage(message as any, cb, this);
  }
  static create<T extends GenericActorFunctions = GenericActorFunctions>(
    actorname: tsfile | URL | ActorSource,
    base?: tsfile | URL,
    options?: ActorCreateOptions,
  ): Promise<ActorRef<T>> {
    return this.defaultInstance.create<T>(actorname, base, options);
  }
  static replace(
    target: ActorId | ActorRef<any>,
    module: tsfile | URL | ActorSource,
  ): Promise<void> {
    return this.defaultInstance.replace(target, module);
  }
  static find(name: string): Promise<ActorId | null> {
    return this.defaultInstance.find(name);
  }
  static onContactRemoved(listener: (contact: ActorId) => void): () => void {
    return this.defaultInstance.onContactRemoved(listener);
  }
  static shutdown(
    target: ActorId | ActorRef<any>,
    options?: ActorShutdownOptions,
  ): Promise<void> {
    return this.defaultInstance.shutdown(target, options);
  }
  static setTopic(topic: string, options?: { key?: string }) {
    this.defaultInstance.setTopic(topic, options);
  }
  static delTopic(topic: string) {
    this.defaultInstance.delTopic(topic);
  }
  static client<T extends GenericActorFunctions = GenericActorFunctions>(
    actorId: ActorId,
  ): ActorRef<T> {
    return this.defaultInstance.client<T>(actorId);
  }
  static PostMessage<
    T extends Record<string, (payload: any, ctx?: any) => any>,
  >(
    message: MessageFrom<T>,
    cb: true,
  ): Promise<ReturnFrom<T, typeof message>>;
  static PostMessage<
    T extends Record<string, (payload: any, ctx?: any) => any>,
  >(
    message: MessageFrom<T>,
    cb?: false | undefined,
  ): void;
  static PostMessage(message: any, cb?: boolean): any {
    return this.defaultInstance.PostMessage(message, cb as true);
  }
}
