// Worker interface
export const worker = self as unknown as Worker;

// ToAddress type
export type ActorId = string & { readonly __actorID: unique symbol };

export type TopicName = string & { readonly __topicName: unique symbol };

export const ActorIdValue = Symbol.for("stageforge.actorId");

export type ActorRefBase = {
  readonly [ActorIdValue]: ActorId;
  toString(): string;
  valueOf(): string;
  [Symbol.toPrimitive](): string;
};

type AwaitedReturn<T> = T extends Promise<infer U> ? U : T;

type ActorMethod<F> = F extends (payload: infer P) => infer R
  ? unknown extends P ? () => Promise<AwaitedReturn<R>>
  : [P] extends [null | undefined | void] ? () => Promise<AwaitedReturn<R>>
  : (payload: P) => Promise<AwaitedReturn<R>>
  : never;

export type ActorDefaultMethods = {
  ADDCONTACT(contacts: ActorId | ActorId[]): Promise<true>;
  REMOVECONTACT(contacts: ActorId | ActorId[]): Promise<true>;
};

export type ActorRef<T extends Record<string, (payload: any, ctx?: any) => any>> =
  & ActorId
  & ActorRefBase
  & ActorDefaultMethods
  & {
    [K in keyof T as K extends `__${string}` ? never : K]: ActorMethod<T[K]>;
  };

/** Alias matching stageforge 0.3.0's `ActorClient<T>`. */
export type ActorClient<T extends Record<string, (payload: any, ctx?: any) => any>> = ActorRef<T>;

export function resolveActorId(value: unknown): ActorId {
  if (typeof value === "object" && value !== null && ActorIdValue in value) {
    return (value as ActorRefBase)[ActorIdValue];
  }
  return value as ActorId;
}

export function createActorId(value: string): ActorId {
  // Validate format: name@uuid
  if (
    !/^[^@]+@[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
      .test(value)
  ) {
    throw new Error(
      `Invalid ActorId format: ${value}. Must be in the format name@uuid`,
    );
  }
  return value as ActorId;
}

export function createTopicName(name: string): TopicName {
  return name as TopicName;
}

// BaseState interface
export interface BaseState {
  name: string;
  id: ActorId;
  addressBook: Set<ActorId>;
  topics: Set<TopicName>;
}

export function actorState<T extends object>(state: T): T & BaseState {
  return {
    id: "",
    addressBook: new Set(),
    topics: new Set(),
    ...state,
  } as T & BaseState;
}

export const System = "SYSTEM" as ActorId;

export type SystemType = typeof System;

// Message Address Interfaces

// SystemCommand interface
export interface SystemCommand {
  fm: typeof System;
  to: string;
}

// WorkerToSystem interface
export interface WorkerToSystem {
  fm: string;
  to: typeof System;
}

// Union of single address types
export type MessageAddressSingle = PairAddress | SystemCommand | WorkerToSystem;

// Address with array of strings or single string
export interface MessageAddressArray {
  fm: string;
  to: string | string[];
}

// Union of all possible message addresses
export type MessageAddress = MessageAddressSingle | MessageAddressArray;

// MessageType type
export type MessageType = GenericMessage;

// CallbackType type
type CallbackType<T extends string> = `CB:${T}`;

// tsfile type
export type tsfile = string;

/** Serializable key selecting a worker implementation registered by PostalService. */
export type WorkerKind = string;

export type ActorCreateOptions = {
  worker?: WorkerKind;
  /**
   * Stop the new actor when its creator stops or its worker dies. A hot reload of the creator
   * keeps it. Without this, created actors live until they are shut down themselves. Defaults to
   * the creator's `PostMan.ownsCreated`.
   */
  owned?: boolean;
};

// BaseMessage interface
export type BaseMessage<K extends MessageType> = {
  /** Distinguishes replies to self from requests on the same actor route. */
  reply?: true;
  type: any | CallbackType<any>;
  payload?: unknown;
};

// AddressedMessage interface
export type AddressedMessage<K extends MessageType> = BaseMessage<K> & {
  address: {
    fm: ActorId;
    to: ActorId | ActorId[];
  };
  transfer?: Transferable[];
  /** Local transport TLS channel binding attached by `RemoteConnection` on receive (never from wire). */
  _channelBinding?: string;
};

// TargetedMessage interface
export type TargetedMessage<K extends MessageType> = BaseMessage<K> & {
  target: ActorId | ActorId[];
  /** Passed as `postMessage` transfer list; stripped before clone (single target only). */
  transfer?: Transferable[];
};

// Message type
export type Message = AddressedMessage<MessageType>;
export type TargetMessage = TargetedMessage<MessageType>;

// GenericMessage interface
export type GenericMessage = {
  address: {
    fm: ActorId;
    to: ActorId | ActorId[];
  };
  type: string;
  payload?: unknown;
  transfer?: Transferable[];
};

// AcFnRet type
type AcFnRet = void | Promise<void> | unknown | Promise<unknown>;

// GenericActorFunctions type
export type GenericActorFunctions = {
  /** The second argument is the incoming addressed message, including its sender. */
  readonly [key: string]: (payload: any, message: Message) => AcFnRet;
};

// Actor interface to represent an actor in the system
export interface ActorW {
  /** The actor that created this one with `owned: true`; it stops when that actor stops. */
  ownerActorId?: ActorId;
  /** Identity sharing the local host actor worker. */
  hostActorId?: ActorId;
  /** Owned actor behind a local debug proxy route, if different from worker. */
  ownerWorker?: Worker;
  /** Missing means locally owned, for compatibility with existing actor entries. */
  ownership?: "local" | "external";
  proxyTransport?: string;
  proxyEndpoint?: unknown;
  worker: Worker;
  workerKind?: WorkerKind;
  actorname?: string;
  base?: string | URL;
  workerUrl?: string;
  createdAt?: number;
  reloadedAt?: number;
  reloadCount?: number;
}

// PairAddress interface
export interface PairAddress {
  fm: string;
  to: string;
}

// NonArrayAddress type
export type NonArrayAddress = PairAddress | SystemCommand | WorkerToSystem;

export type MessageFrom<T extends Record<string, (p: any, ctx?: any) => any>> = {
  [K in keyof T]: {
    type: K;
    payload?: Parameters<T[K]>[0];
    target: string | string[];
    transfer?: Transferable[];
  };
}[keyof T];

export type ReturnFrom<
  T extends Record<string, (p: any, ctx?: any) => any>,
  M extends MessageFrom<T>,
> = ReturnType<T[M["type"]]>;
