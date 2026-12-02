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

export class PostMan {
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
  readonly hosted: boolean;
  readonly transports: TransportScope;
  readonly ready: Promise<void>;
  private disposed = false;
  private initializing = false;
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
    this.functions = { ...createDefaultActorFunctions(this), ...handlers };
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
    actorname: tsfile | URL,
    base?: tsfile | URL,
    options?: ActorCreateOptions,
  ): Promise<ActorRef<T>> {
    //console.log("create", actorname)
    interface payload {
      actorname: tsfile | URL;
      base?: tsfile | URL;
      worker?: string;
    }
    const payload: payload = {
      actorname,
      ...(base ? { base } : {}),
      ...(options?.worker ? { worker: options.worker } : {}),
    };
    const result = await this.PostMessage({
      target: System,
      type: "CREATE",
      payload: payload,
    }, true) as ActorId;
    routeLog.trace("postman-create-result {actorname} -> {result}", {
      event: "postman-create-result",
      requester: this.state.id,
      actorname,
      base,
      worker: options?.worker,
      result,
    });

    this.state.addressBook.add(result);
    return createActorRef<T>(result, this);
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
    actorname: tsfile | URL,
    base?: tsfile | URL,
    options?: ActorCreateOptions,
  ): Promise<ActorRef<T>> {
    return this.defaultInstance.create<T>(actorname, base, options);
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
