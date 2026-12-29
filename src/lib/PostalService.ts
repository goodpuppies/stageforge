import { type ActorSource, writeActorSource } from "./ActorSource.ts";
import { Signal } from "./Signal.ts";
import {
  type ActorId,
  type ActorW,
  createActorId,
  createTopicName,
  type GenericActorFunctions,
  type Message,
  type MessageFrom,
  resolveActorId,
  type ReturnFrom,
  System,
  type TopicName,
  type WorkerKind,
} from "./types.ts";
import { PostMessage, runFunctions } from "./shared.ts";
import { popTransferForPost, resolveActorRefsForClone } from "./utils.ts";
import { getLogger } from "@logtape/logtape";

const postalLog = getLogger(["stageforge", "postal"]);
const perfLog = getLogger(["stageforge", "postal", "perf"]);
import {
  handleTransportCancel,
  handleTransportOffer,
  handleTransportSignal,
  localLocality,
  setTransportEndpoint,
  type TransportOffer,
} from "./Transport.ts";
import { StandardizeAddress } from "./utils.ts";
import {
  isSealedTopicRecord,
  sealTopicRecord,
  SignalingClient,
  type TopicRecord,
  unsealTopicRecord,
  type WireTopicRecord,
} from "./SignalingClient.ts";
import {
  attachNativeSubprocess,
  type NativeSubprocessOptions,
} from "./NativeStdioProxy.ts";
import {
  type RemoteCarrierKind,
  RemoteConnection,
  type RemoteHost,
  type RemoteMessagePolicy,
  TOPIC_RECORD,
} from "./Remote.ts";

import {
  type ActorInspectInfo,
  type ActorShutdownOptions,
  inspectActors,
  rebootActorGraph,
  type RebootPayload,
  restoreActor,
  type RootActorConfig,
  shutdownActor,
  snapshotActor,
} from "./ActorLifecycle.ts";

// Worker constructor type that matches the standard Worker constructor
export type ProxyTransportFactory = (endpoint: unknown) => Worker;

export type WorkerConstructor = new (
  scriptURL: string | URL,
  options?: WorkerOptions,
) => Worker;
/** How often local topic members are re-announced (see `initSignalingClient`). */
const TOPIC_REANNOUNCE_MS = 15_000;
const ACTOR_CREATION_TIMEOUT_MS = (() => {
  const configured = typeof Deno === "undefined"
    ? NaN
    : Number(Deno.env.get("PETPLAY_ACTOR_CREATION_TIMEOUT_MS"));
  if (Number.isFinite(configured) && configured >= 1_000) return configured;
  // Native Deno workers can spend well over 15 seconds evaluating the initial
  // dependency graph on a cold Linux cache or a busy development machine.
  return 60_000;
})();
interface custompayload {
  actorname: string;
  base?: string | URL;
  worker?: WorkerKind;
  owned?: boolean;
}

interface ReloadPayload {
  actorId: ActorId;
}

interface PerfData {
  type: "MessageProcessed" | "PostalServiceSyncSend" | "PostalServiceAsyncSend";
  messageType: string; // Base message type e.g. "GETHMDPOSITION"
  from: string;
  to: string;
  durationMs: number;
  timestamp: number;
  system?: boolean;
  relay?: boolean;
}

function perfRouteString(value: string | string[]): string {
  return Array.isArray(value) ? value.join(",") : value;
}

export class PostalService {
  public static actors: Map<ActorId, ActorW> = new Map();
  public static lastSender: ActorId | null = null;
  /**
   * An actor worker's error. `workerUrl` is the module the worker was created from, for an actor
   * this PostalService created (none for a proxy), so the host can tell which actor failed:
   * calling `event.preventDefault()` keeps the error from being rethrown in the host.
   */
  public static onActorWorkerError?: (event: ErrorEvent, workerUrl?: string) => void;
  private static topicRegistry: Map<TopicName, Set<ActorId>> = new Map();
  private callbackMap: Map<symbol, Signal<any>> = new Map();
  private static WorkerClass: WorkerConstructor = Worker;
  private readonly workerRegistry = new Map<WorkerKind, WorkerConstructor>();
  private readonly proxyRegistry = new Map<string, ProxyTransportFactory>();
  private signalingClient: SignalingClient | null = null;
  private static mainInstance: PostalService | null = null;
  private static rootActor: RootActorConfig | null = null;
  private remoteCarrier: RemoteCarrierKind | null = null;
  private remoteEndpoint: Promise<unknown> | null = null;
  private readonly connections = new Set<RemoteConnection>();
  private readonly dialing = new Map<string, Promise<RemoteConnection>>();
  private reannounceTimer: number | null = null;
  private static rebootInProgress = false;

  // Performance Metrics
  private static messageTimings: PerfData[] = [];
  private static readonly MAX_TIMINGS = 1000; // Store last 1000 timings
  private static _isPerfLoggingPhysicallyOn = false; // New internal state, off by default
  private static perfLogConsoleThresholdMs = 1.0; // Log to console if duration > this
  private static lastPerfSummaryTime = 0;
  private static readonly perfSummaryIntervalMs = 2000; // 2 seconds
  private static currentPeriodPerfData: PerfData[] = [];
  private static perfSummaryTimer: number | null = null; // Deno returns number for setInterval

  // New getter/setter for performance logging
  public static get performanceLoggingActive(): boolean {
    return PostalService._isPerfLoggingPhysicallyOn;
  }

  public static set performanceLoggingActive(enabled: boolean) {
    PostalService._isPerfLoggingPhysicallyOn = enabled; // Set the internal state

    if (enabled) {
      postalLog.debug("Performance logging ENABLED.");
      if (PostalService.perfSummaryTimer === null) {
        PostalService.lastPerfSummaryTime = performance.now();
        PostalService.currentPeriodPerfData = [];
        PostalService.perfSummaryTimer = setInterval(
          PostalService.logPerfSummary,
          PostalService.perfSummaryIntervalMs,
        ) as unknown as number;
        postalLog.debug("Perf summary timer STARTED with interval {intervalMs}ms.", {
          intervalMs: PostalService.perfSummaryIntervalMs,
        });
      } else {
        postalLog.debug("Perf summary timer was already running.");
      }
    } else {
      postalLog.debug("Performance logging DISABLED.");
      if (PostalService.perfSummaryTimer !== null) {
        clearInterval(PostalService.perfSummaryTimer);
        PostalService.perfSummaryTimer = null;
        postalLog.debug("Perf summary timer STOPPED.");
        if (PostalService.currentPeriodPerfData.length > 0) {
          postalLog.debug("Logging final performance summary data...");
          PostalService.logPerfSummary();
        }
      }
    }
  }

  // Constructor: accepts an optional custom Worker class and/or System proto-actor handlers
  // (mirroring `new PostMan(state, functions)` for main-thread-only capabilities).
  constructor(
    customWorkerClassOrFunctions?: WorkerConstructor | GenericActorFunctions,
    functions?: GenericActorFunctions,
  ) {
    PostalService.mainInstance = this;
    let customWorkerClass: WorkerConstructor | undefined;
    let systemHandlers: GenericActorFunctions | undefined = functions;
    if (typeof customWorkerClassOrFunctions === "function") {
      customWorkerClass = customWorkerClassOrFunctions;
    } else if (
      customWorkerClassOrFunctions &&
      typeof customWorkerClassOrFunctions === "object"
    ) {
      systemHandlers = customWorkerClassOrFunctions;
    }
    if (customWorkerClass) {
      PostalService.WorkerClass = customWorkerClass;
      postalLog.debug("Using custom Worker implementation");
    }
    if (systemHandlers) {
      // Custom System handlers live alongside built-in runtime functions; built-ins stay intact.
      this.functions = { ...systemHandlers, ...this.functions };
    }
    setTransportEndpoint({
      id: () => System as unknown as ActorId,
      post: <T>(
        target: ActorId,
        type: string,
        payload: unknown,
        transfer?: Transferable[],
      ) =>
        this.PostMessage(
          {
            target,
            type,
            payload,
            ...(transfer?.length ? { transfer } : {}),
          } as never,
          true,
        ) as Promise<T>,
      postNoReply: (
        target: ActorId,
        type: string,
        payload: unknown,
        transfer?: Transferable[],
      ) =>
        this.PostMessage(
          {
            target,
            type,
            payload,
            ...(transfer?.length ? { transfer } : {}),
          } as never,
          false,
        ),
    });
  }

  /** Register an explicitly selectable worker backend for actor creation. */
  registerWorker(kind: WorkerKind, workerClass: WorkerConstructor): this {
    if (kind.trim().length === 0) {
      throw new Error("Worker kind must not be empty");
    }
    this.workerRegistry.set(kind, workerClass);
    return this;
  }

  registerProxyTransport(kind: string, factory: ProxyTransportFactory): this {
    if (!kind.trim()) throw new Error("Proxy transport kind must not be empty");
    this.proxyRegistry.set(kind, factory);
    return this;
  }

  connectProxy(
    actorId: ActorId,
    transport: string,
    endpoint: unknown,
  ): ActorId {
    createActorId(actorId);
    if (PostalService.actors.has(actorId)) {
      throw new Error(`Actor already registered: ${actorId}`);
    }
    const factory = this.proxyRegistry.get(transport);
    if (!factory) throw new Error(`Unknown proxy transport: ${transport}`);
    return this.attachProxy(actorId, factory(endpoint), {
      transport,
      endpoint,
    });
  }

  /** Attach a route to an already initialized actor. Does not send INIT or await LOADED.
   * `worker.terminate()` must close only this proxy's local transport, never stop the peer.
   */
  attachProxy(
    actorId: ActorId,
    worker: Worker,
    metadata?: { transport?: string; endpoint?: unknown },
  ): ActorId {
    createActorId(actorId);
    if (PostalService.actors.has(actorId)) {
      throw new Error(`Actor already registered: ${actorId}`);
    }
    worker.onmessage = (event: MessageEvent) => {
      void this.OnMessage(event.data).catch((error) =>
        PostalService.onActorWorkerError?.(
          new ErrorEvent("error", { error, message: String(error) }),
        )
      );
    };
    worker.onerror = (event) => PostalService.onActorWorkerError?.(event);
    worker.onmessageerror = () =>
      PostalService.onActorWorkerError?.(
        new ErrorEvent("messageerror", {
          message: `Proxy message error: ${actorId}`,
        }),
      );
    PostalService.actors.set(actorId, {
      worker,
      ownership: "external",
      proxyTransport: metadata?.transport,
      proxyEndpoint: metadata?.endpoint,
      createdAt: Date.now(),
      reloadCount: 0,
    });
    return actorId;
  }

  /** Replace an existing external proxy's route in place (e.g. discovery → direct upgrade). */
  replaceProxy(
    actorId: ActorId,
    worker: Worker,
    metadata?: { transport?: string; endpoint?: unknown },
  ): ActorId {
    createActorId(actorId);
    const existing = PostalService.actors.get(actorId);
    if (!existing) return this.attachProxy(actorId, worker, metadata);
    if (existing.ownership !== "external") {
      throw new Error(`Actor is locally owned: ${actorId}`);
    }
    worker.onmessage = (event: MessageEvent) => {
      void this.OnMessage(event.data).catch((error) =>
        PostalService.onActorWorkerError?.(
          new ErrorEvent("error", { error, message: String(error) }),
        )
      );
    };
    worker.onerror = (event) => PostalService.onActorWorkerError?.(event);
    worker.onmessageerror = () =>
      PostalService.onActorWorkerError?.(
        new ErrorEvent("messageerror", {
          message: `Proxy message error: ${actorId}`,
        }),
      );
    existing.worker = worker;
    existing.proxyTransport = metadata?.transport;
    existing.proxyEndpoint = metadata?.endpoint;
    return actorId;
  }

  /** Remove an external route without sending SHUTDOWN/INIT or changing remote state. */
  detachProxy(actorId: ActorId, expectedWorker?: Worker): boolean {
    const actor = PostalService.actors.get(actorId);
    if (!actor) return false;
    if (actor.ownership !== "external") {
      throw new Error(`Actor is locally owned: ${actorId}`);
    }
    if (expectedWorker && actor.worker !== expectedWorker) {
      return false;
    }
    // If another open connection (e.g. discovery) still routes this actor, downgrade back to it
    // instead of stranding the actor when a direct connection is revoked.
    if (expectedWorker) {
      for (const conn of this.connections) {
        if (!conn.isClosed && conn.routes().includes(actorId)) {
          const fallback = conn.routeWorker(actorId);
          if (fallback && fallback !== expectedWorker) {
            this.replaceProxy(actorId, fallback, {
              transport: conn.kind,
              endpoint: conn.endpoint,
            });
            return false;
          }
        }
      }
    }
    // Permit transport shutdown to reject pending requests through the still-wired route.
    actor.worker.terminate();
    actor.worker.onmessage = null;
    actor.worker.onerror = null;
    actor.worker.onmessageerror = null;
    PostalService.actors.delete(actorId);
    for (const contacts of PostalService.topicRegistry.values()) {
      contacts.delete(actorId);
    }
    return true;
  }

  private resolveWorkerClass(kind?: WorkerKind): WorkerConstructor {
    if (kind == null) return PostalService.WorkerClass;
    const workerClass = this.workerRegistry.get(kind);
    if (!workerClass) {
      throw new Error(`Unknown worker kind: ${kind}`);
    }
    return workerClass;
  }

  // Method to get and clear performance stats
  public static getPerfStats() {
    const stats = [...PostalService.messageTimings];
    PostalService.messageTimings = [];
    return stats;
  }

  private static logPerfSummary(): void {
    const now = performance.now();
    const actualIntervalMs = now - PostalService.lastPerfSummaryTime;
    const pendingRepliesCount = PostalService.mainInstance
      ? PostalService.mainInstance.callbackMap.size
      : 0;

    const dataToSummarize = [...PostalService.currentPeriodPerfData];
    PostalService.currentPeriodPerfData = []; // Clear for the next interval

    if (dataToSummarize.length === 0) {
      perfLog.debug("perf summary (idle)", {
        intervalMs: parseFloat(actualIntervalMs.toFixed(3)),
        totalMessages: 0,
        totalProcessingTimeMs: 0,
        avgProcessingTimeMs: 0,
        minProcessingTimeMs: 0,
        maxProcessingTimeMs: 0,
        p95ProcessingTimeMs: 0,
        pendingRepliesCount: pendingRepliesCount,
        mostFrequentMessageType: "N/A",
        mostFrequentMessageCount: 0,
        mostTimeConsumingMessageType: "N/A",
        totalTimeForMostConsumingTypeMs: 0,
      });
      PostalService.lastPerfSummaryTime = now;
      return;
    }

    const numMessages = dataToSummarize.length;
    let totalDurationMs = 0;
    const typeCounts: Record<string, number> = {};
    const typeDurations: Record<string, number> = {};
    let minDurationMs = Infinity;
    let maxDurationMs = 0;
    const allDurations: number[] = [];

    for (const entry of dataToSummarize) {
      totalDurationMs += entry.durationMs;
      typeCounts[entry.messageType] = (typeCounts[entry.messageType] || 0) + 1;
      typeDurations[entry.messageType] =
        (typeDurations[entry.messageType] || 0) + entry.durationMs;
      minDurationMs = Math.min(minDurationMs, entry.durationMs);
      maxDurationMs = Math.max(maxDurationMs, entry.durationMs);
      allDurations.push(entry.durationMs);
    }

    const avgDurationMs = totalDurationMs / numMessages;

    allDurations.sort((a, b) => a - b);
    const p95Index = Math.min(
      Math.ceil(numMessages * 0.95) - 1,
      numMessages - 1,
    );
    const p95DurationMs = allDurations[p95Index];

    let mostFrequentMessageType = "N/A";
    let mostFrequentMessageCount = 0;
    for (const type in typeCounts) {
      if (typeCounts[type] > mostFrequentMessageCount) {
        mostFrequentMessageCount = typeCounts[type];
        mostFrequentMessageType = type;
      }
    }

    let mostTimeConsumingMessageType = "N/A";
    let totalTimeForMostConsumingTypeMs = 0;
    for (const type in typeDurations) {
      if (typeDurations[type] > totalTimeForMostConsumingTypeMs) {
        totalTimeForMostConsumingTypeMs = typeDurations[type];
        mostTimeConsumingMessageType = type;
      }
    }

    perfLog.debug("perf summary {totalMessages} msgs avg={avgProcessingTimeMs}ms p95={p95ProcessingTimeMs}ms", {
      intervalMs: parseFloat(actualIntervalMs.toFixed(3)),
      totalMessages: numMessages,
      totalProcessingTimeMs: parseFloat(totalDurationMs.toFixed(3)),
      avgProcessingTimeMs: parseFloat(avgDurationMs.toFixed(3)),
      minProcessingTimeMs: parseFloat(minDurationMs.toFixed(3)),
      maxProcessingTimeMs: parseFloat(maxDurationMs.toFixed(3)),
      p95ProcessingTimeMs: parseFloat(p95DurationMs.toFixed(3)),
      pendingRepliesCount: pendingRepliesCount,
      mostFrequentMessageType,
      mostFrequentMessageCount,
      mostTimeConsumingMessageType,
      totalTimeForMostConsumingTypeMs: parseFloat(
        totalTimeForMostConsumingTypeMs.toFixed(3),
      ),
    });

    PostalService.lastPerfSummaryTime = now;
  }

  //#region remote actors and topics
  /**
   * Connect to the topic server. Topic members in other processes are found through it and
   * reached through the carrier given to {@link registerRemoteCarrier}.
   *
   * The server keeps nothing. An earlier member hears a later one's join and dials it, sending
   * its own record over the new connection; local members are also re-announced every
   * `reannounceMs` (default {@link TOPIC_REANNOUNCE_MS}), for the rare race where neither side
   * heard the other.
   */
  initSignalingClient(
    serverUrl: string,
    options: { reannounceMs?: number } = {},
  ): void {
    postalLog.debug("initializing signaling client {serverUrl}", { serverUrl });
    this.signalingClient = new SignalingClient(serverUrl);
    this.signalingClient.onRecord = (record) =>
      void this.onWireTopicRecord(record).catch((error) =>
        postalLog.warning("topic record failed: {error}", { error })
      );
    void this.signalingClient.connect();
    if (this.reannounceTimer === null) {
      this.reannounceTimer = setInterval(
        () => void this.reannounce(),
        options.reannounceMs ?? TOPIC_REANNOUNCE_MS,
      ) as unknown as number;
      (globalThis as { Deno?: { unrefTimer(id: number): void } }).Deno
        ?.unrefTimer(
          this.reannounceTimer,
        );
    }
  }

  private remotePolicy: RemoteMessagePolicy | null = null;
  private directEndpointPromise: Promise<unknown> | null = null;
  /** Optional symmetric AES-256-GCM keys (base64url) per topic, used to seal records on the topic server. */
  private readonly topicKeys = new Map<TopicName, string>();

  /** Install a policy gate for incoming remote actor messages. */
  setRemotePolicy(policy: RemoteMessagePolicy | null): this {
    this.remotePolicy = policy;
    return this;
  }

  /**
   * How this process is reached from others: one carrier per process (an iroh node in
   * PetPlay). Its endpoint goes into public topic records, so it must be `publishable`.
   */
  registerRemoteCarrier(kind: RemoteCarrierKind): this {
    if (!kind.publishable) {
      throw new Error(
        `Carrier ${kind.kind} is not safe to publish in topic records`,
      );
    }
    this.remoteCarrier = kind;
    this.remoteEndpoint = null;
    this.directEndpointPromise = null;
    return this;
  }

  /** Stop topics and remote routes: the topic server connection, re-announcing, connections. */
  closeRemote(reason = "closed"): void {
    if (this.reannounceTimer !== null) clearInterval(this.reannounceTimer);
    this.reannounceTimer = null;
    this.signalingClient?.close();
    this.signalingClient = null;
    for (const connection of [...this.connections]) connection.close(reason);
    this.dialing.clear();
    this.directEndpointPromise = null;
  }

  /** Dial a trusted peer's direct P2P endpoint, reusing an open direct connection if present. */
  private connectDirectTo(endpoint: unknown): Promise<RemoteConnection> {
    const kind = this.remoteCarrier;
    if (!kind?.connectDirect) {
      return Promise.reject(new Error("remote carrier does not support direct connections"));
    }
    const key = `direct:${JSON.stringify(endpoint)}`;
    const open = [...this.connections].find((c) =>
      c.tier === "direct" && c.endpoint !== null && JSON.stringify(c.endpoint) === JSON.stringify(endpoint)
    );
    if (open) return Promise.resolve(open);
    let dialing = this.dialing.get(key);
    if (!dialing) {
      dialing = kind.connectDirect(endpoint)
        .then((carrier) =>
          this.track(
            new RemoteConnection(this.remoteHost, carrier, kind.kind, endpoint),
          )
        )
        .finally(() => this.dialing.delete(key));
      this.dialing.set(key, dialing);
    }
    return dialing;
  }

  remoteConnections(): RemoteConnection[] {
    return [...this.connections];
  }

  /** This process's carrier endpoint, listening on first use; null if there is none or it failed. */
  private async ownEndpoint(): Promise<unknown | null> {
    const kind = this.remoteCarrier;
    if (!kind) return null;
    this.remoteEndpoint ??= kind.listen((carrier) =>
      this.track(
        new RemoteConnection(this.remoteHost, carrier, kind.kind, null),
      )
    );
    try {
      return await this.remoteEndpoint;
    } catch (error) {
      // Retry on the next join rather than caching the failure.
      this.remoteEndpoint = null;
      postalLog.error("remote carrier {kind} unavailable: {error}", {
        kind: kind.kind,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  private track(connection: RemoteConnection): RemoteConnection {
    this.connections.add(connection);
    void connection.closed.then(() => this.connections.delete(connection));
    return connection;
  }

  /** The open connection to `endpoint`, dialing it if there is none. */
  private connectTo(endpoint: unknown): Promise<RemoteConnection> {
    const kind = this.remoteCarrier!;
    const key = JSON.stringify(endpoint);
    const open = [...this.connections].find((c) =>
      c.endpoint !== null && JSON.stringify(c.endpoint) === key
    );
    if (open) return Promise.resolve(open);
    let dialing = this.dialing.get(key);
    if (!dialing) {
      dialing = kind.connect(endpoint)
        .then((carrier) =>
          this.track(
            new RemoteConnection(this.remoteHost, carrier, kind.kind, endpoint),
          )
        )
        .finally(() => this.dialing.delete(key));
      this.dialing.set(key, dialing);
    }
    return dialing;
  }

  private async ownRecord(
    type: TopicRecord["type"],
    topic: TopicName,
    actorId: ActorId,
  ): Promise<TopicRecord> {
    const endpoint = type === "join" ? await this.ownEndpoint() : null;
    return {
      type,
      topic,
      actorId,
      routes: endpoint === null
        ? []
        : [{ transport: this.remoteCarrier!.kind, endpoint }],
    };
  }

  private isLocal(actorId: ActorId): boolean {
    const actor = PostalService.actors.get(actorId);
    return !!actor && actor.ownership !== "external";
  }

  private localMembers(topic: TopicName): ActorId[] {
    return [...(PostalService.topicRegistry.get(topic) ?? [])].filter((id) =>
      this.isLocal(id)
    );
  }

  /** Add a member and tell the local members about it (other processes tell their own). */
  private addMember(topic: TopicName, member: ActorId): void {
    let members = PostalService.topicRegistry.get(topic);
    if (!members) PostalService.topicRegistry.set(topic, members = new Set());
    if (members.has(member)) return;
    members.add(member);
    const local = this.isLocal(member);
    for (const other of members) {
      if (other === member) continue;
      if (this.isLocal(other)) {
        this.PostMessage({
          target: other,
          type: "ADDCONTACT",
          payload: member,
        });
      }
      if (local) {
        this.PostMessage({
          target: member,
          type: "ADDCONTACT",
          payload: other,
        });
      }
    }
  }

  private removeMember(topic: TopicName, member: ActorId): void {
    const members = PostalService.topicRegistry.get(topic);
    if (!members?.delete(member)) return;
    const local = this.isLocal(member);
    for (const other of members) {
      if (this.isLocal(other)) {
        this.PostMessage({
          target: other,
          type: "REMOVECONTACT",
          payload: member,
        });
      }
      if (local) {
        this.PostMessage({
          target: member,
          type: "REMOVECONTACT",
          payload: other,
        });
      }
    }
  }

  /**
   * A record from the topic server, or sent over `via` by the actor it describes. A new remote
   * member is routed and introduced to the local members; if it came from the topic server, we
   * dial it and send our members' records along, since it cannot have heard them.
   */
  private async onTopicRecord(
    record: TopicRecord,
    via?: RemoteConnection,
  ): Promise<void> {
    if (this.isLocal(record.actorId)) return;
    const topic = createTopicName(record.topic);
    if (record.type === "leave") {
      this.removeMember(topic, record.actorId);
      return;
    }
    const locals = this.localMembers(topic);
    if (locals.length === 0) return;
    if (PostalService.topicRegistry.get(topic)?.has(record.actorId)) return;
    let connection = via;
    if (!connection && !PostalService.actors.has(record.actorId)) {
      const kind = this.remoteCarrier;
      const route = kind &&
        record.routes.find((r) => r.transport === kind.kind);
      if (!route) return; // Not reachable from here; it will reach us when it hears our record.
      connection = await this.connectTo(route.endpoint);
      connection.attach(record.actorId);
    }
    if (!PostalService.actors.has(record.actorId)) return;
    // Record the remote peer's publishable endpoint on incoming connections too, so this actor
    // can later be introduced to a third party via `ADDCONTACT`.
    const learnedRoute = this.remoteCarrier &&
      record.routes.find((r) => r.transport === this.remoteCarrier!.kind);
    if (learnedRoute && learnedRoute.endpoint != null) {
      if (connection && connection.endpoint == null) {
        connection.endpoint = learnedRoute.endpoint;
      }
      const entry = PostalService.actors.get(record.actorId);
      if (entry && entry.proxyEndpoint == null) {
        entry.proxyEndpoint = learnedRoute.endpoint;
      }
    }
    this.addMember(topic, record.actorId);
    if (via || !connection) return;
    for (const member of locals) {
      connection.send({
        address: { fm: member, to: record.actorId },
        type: TOPIC_RECORD,
        payload: await this.ownRecord("join", topic, member),
      } as Message);
    }
  }

  private async publishTopicRecord(
    type: TopicRecord["type"],
    topic: TopicName,
    actorId: ActorId,
  ): Promise<void> {
    if (!this.signalingClient) return;
    const key = this.topicKeys.get(topic);
    const record = await this.ownRecord(type, topic, actorId);
    if (type === "join" && !this.localMembers(topic).includes(actorId)) return;
    const wire: WireTopicRecord = key ? await sealTopicRecord(record, key) : record;
    this.signalingClient?.publish(wire);
  }

  private async onWireTopicRecord(wire: WireTopicRecord): Promise<void> {
    const topic = createTopicName(wire.topic);
    const key = this.topicKeys.get(topic);
    if (isSealedTopicRecord(wire)) {
      if (!key) return;
      const unsealed = await unsealTopicRecord(wire, key);
      if (!unsealed) return;
      await this.onTopicRecord(unsealed);
      return;
    }
    // Reject plaintext records on topics that require sealing so a malicious topic server cannot
    // downgrade or inject unauthenticated joins.
    if (key) return;
    await this.onTopicRecord(wire);
  }

  /** Publish every local member's join again (see {@link initSignalingClient}). */
  private async reannounce(): Promise<void> {
    if (!this.signalingClient) return;
    for (const topic of PostalService.topicRegistry.keys()) {
      for (const actorId of this.localMembers(topic)) {
        await this.publishTopicRecord("join", topic, actorId);
      }
    }
  }

  private readonly remoteHost: RemoteHost = {
    isLocal: (actorId) => this.isLocal(actorId),
    hasRoute: (actorId) => PostalService.actors.has(actorId),
    attachProxy: (actorId, worker, metadata) =>
      this.attachProxy(actorId, worker, metadata),
    replaceProxy: (actorId, worker, metadata) =>
      this.replaceProxy(actorId, worker, metadata),
    detachProxy: (actorId, expectedWorker) =>
      PostalService.actors.get(actorId)?.ownership === "external"
        ? this.detachProxy(actorId, expectedWorker)
        : false,
    deliver: (message) => this.OnMessage(message),
    allowRemoteMessage: (message, connection) =>
      this.remotePolicy ? this.remotePolicy(message, connection) : true,
    canAdoptRoute: (actorId, connection) => {
      if (this.isLocal(actorId)) return false;
      const activeWorker = PostalService.actors.get(actorId)?.worker;
      if (!activeWorker) return true;
      let owner: RemoteConnection | null = null;
      for (const conn of this.connections) {
        if (conn.routeWorker(actorId) === activeWorker) {
          owner = conn;
          break;
        }
      }
      if (!owner || owner === connection) return true;
      // Allow upgrading an actor learned on a discovery link onto a direct connection.
      if (owner.tier === "discovery" && connection.tier === "direct") return true;
      // Allow the same authenticated peer on the same tier (reconnect, or both sides dialed at
      // once: each then sends on the connection it opened, and would drop the other's messages).
      if (
        owner.tier === connection.tier &&
        owner.peerId !== null &&
        owner.peerId === connection.peerId
      ) {
        return true;
      }
      return false;
    },
    topicRecord: (record, connection) =>
      void this.onTopicRecord(record, connection).catch((error) =>
        postalLog.warning("topic record failed: {error}", { error })
      ),
    describeContact: (actorId) => {
      if (this.isLocal(actorId)) return { actorId, sameConnection: true };
      const actor = PostalService.actors.get(actorId);
      if (actor?.proxyTransport && actor.proxyEndpoint != null) {
        return {
          actorId,
          routes: [{
            transport: actor.proxyTransport,
            endpoint: actor.proxyEndpoint,
          }],
        };
      }
      return null;
    },
    ensureRoute: async (actorId, routes) => {
      if (this.isLocal(actorId) || PostalService.actors.has(actorId)) return;
      const kind = this.remoteCarrier;
      const route = kind && routes.find((r) => r.transport === kind.kind);
      if (!route) return;
      const connection = await this.connectTo(route.endpoint);
      connection.attach(actorId);
    },
  };
  //#endregion

  //#region postalservice core

  public functions: GenericActorFunctions = {
    REGISTER_HOSTED: (payload: { actorId: ActorId }, message: Message) => {
      this.assertOpen("register a hosted actor");
      const hostActorId = message.address.fm;
      const host = PostalService.actors.get(hostActorId);
      if (!host || host.ownership === "external" || host.hostActorId) {
        throw new Error("Hosted identities require a local worker host");
      }
      const actorId = createActorId(payload.actorId);
      if (PostalService.actors.has(actorId)) throw new Error(`Actor already exists: ${actorId}`);
      PostalService.actors.set(actorId, {
        worker: host.worker, hostActorId, createdAt: Date.now(), reloadCount: 0,
      });
      return true;
    },
    CREATE: async (payload: custompayload, message: Message) => {
      const source = (payload as { source?: ActorSource }).source;
      const id = await this.add(
        source ? await writeActorSource(source, await this.sourceRoot()) : payload.actorname,
        source ? undefined : payload.base,
        undefined,
        payload.worker,
        payload.owned ? { ownerActorId: message.address.fm as ActorId } : undefined,
      );
      postalLog.debug("created actor {actorId}", { actorId: id });
      return id;
    },
    CREATE_NATIVE: async (payload: NativeSubprocessOptions) => {
      const { actorId } = await attachNativeSubprocess(this, payload);
      return actorId;
    },
    INSPECT: (_payload: null): ActorInspectInfo[] =>
      inspectActors(PostalService.actors),
    RELOAD: async (payload: ReloadPayload): Promise<ActorInspectInfo> => {
      return await this.reload(payload.actorId);
    },
    REPLACE: async (
      payload: { actorId: ActorId; module?: string; source?: ActorSource },
    ): Promise<true> => {
      await this.replace(payload.actorId, payload.source ?? payload.module!);
      return true;
    },
    REBOOT: async (payload: RebootPayload | null): Promise<RootActorConfig> => {
      return await this.reboot(payload ?? null);
    },
    LOADED: (payload: { actorId: ActorId; callbackKey: string }) => {
      postalLog.debug("actor loaded {actorId}", { actorId: payload.actorId });

      for (const [key, signal] of this.callbackMap.entries()) {
        if (key.toString() === payload.callbackKey) {
          signal.trigger(payload.actorId);
          return;
        }
      }

      throw new Error("LOADED message received but no matching callback found");
    },
    DELETE: (payload: ActorId) => {
      if (PostalService.actors.get(payload)?.ownership === "external") {
        this.detachProxy(payload);
      } else PostalService.actors.delete(payload);
    },
    /**
     * Local actors whose name is `payload` (ids are `name@…`), oldest first. For code that cannot
     * be handed an id, such as a mod's actor looked up by the core.
     */
    FIND: (payload: string): ActorId[] =>
      [...PostalService.actors].filter(([id, actor]) =>
        actor.ownership !== "external" && id.startsWith(`${payload}@`)
      ).map(([id]) => id),
    /** For the keepalive: whether an actor runs in this process, elsewhere, or is unknown here. */
    WHERE: (payload: ActorId): "local" | "remote" | "unknown" => {
      const actor = PostalService.actors.get(payload);
      if (!actor) return "unknown";
      return actor.ownership === "external" ? "remote" : "local";
    },
    SHUTDOWN_ACTOR: async (
      payload: { actorId: ActorId; options?: ActorShutdownOptions },
    ) => {
      await this.shutdown(payload.actorId, payload.options);
      return true;
    },
    DIRECT_ENDPOINT: async () => {
      const kind = this.remoteCarrier;
      if (!kind?.directEndpoint) return null;
      await this.ownEndpoint();
      this.directEndpointPromise ??= kind.directEndpoint().catch((error) => {
        this.directEndpointPromise = null;
        throw error;
      });
      return await this.directEndpointPromise;
    },
    ALLOW_DIRECT: (payload: { peerId: string }) => {
      if (typeof payload?.peerId === "string" && payload.peerId) {
        this.remoteCarrier?.allowDirect?.(payload.peerId);
        return true;
      }
      return false;
    },
    REVOKE_DIRECT: (payload: { peerId: string }) => {
      if (typeof payload?.peerId !== "string" || !payload.peerId) return false;
      this.remoteCarrier?.revokeDirect?.(payload.peerId);
      for (const conn of [...this.connections]) {
        if (conn.tier === "direct" && conn.peerId === payload.peerId) {
          conn.close("peer untrusted");
        }
      }
      return true;
    },
    CONNECT_DIRECT: async (
      payload: { endpoint: unknown; actors?: ActorId[] },
    ) => {
      await this.ownEndpoint();
      const connection = await this.connectDirectTo(payload.endpoint);
      for (const actorId of payload.actors ?? []) {
        if (typeof actorId === "string" && !this.isLocal(actorId)) {
          connection.attach(actorId, { replace: true });
        }
      }
      return {
        peerId: connection.peerId,
        tier: connection.tier,
        channelBinding: connection.channelBinding,
        verified: connection.verified,
      };
    },
    VERIFY_DIRECT: (payload: { peerId?: string; channelBinding: string }) => {
      if (typeof payload?.channelBinding !== "string" || !payload.channelBinding) return false;
      let matched = false;
      for (const conn of this.connections) {
        if (
          conn.tier === "direct" &&
          conn.channelBinding === payload.channelBinding &&
          (!payload.peerId || conn.peerId === payload.peerId)
        ) {
          conn.verified = true;
          matched = true;
        }
      }
      return matched;
    },
    REMOTE_PEER_INFO: (payload: { actorId: ActorId }) => {
      const actorId = payload?.actorId;
      if (!actorId) return null;
      // Match the connection that currently owns `actorId`'s active route worker so
      // `channelBinding` always matches the exact connection outbound messages use.
      const activeWorker = PostalService.actors.get(actorId)?.worker;
      let found: RemoteConnection | null = null;
      for (const conn of this.connections) {
        if (activeWorker && conn.routeWorker(actorId) === activeWorker) {
          found = conn;
          break;
        }
        if (conn.routes().includes(actorId)) {
          if (conn.tier === "direct") found = conn;
          else found ??= conn;
        }
      }
      return found
        ? {
          peerId: found.peerId,
          tier: found.tier,
          channelBinding: found.channelBinding,
          kex: found.kex,
          verified: found.verified,
          transportPqAuth: found.transportPqAuth,
        }
        : null;
    },
    TOPICUPDATE: async (payload: { delete: boolean; name: TopicName; key?: string }) => {
      const topic = payload.name;
      const actorId = PostalService.lastSender as ActorId;
      if (!actorId) throw new Error("Cannot update topic: sender ID unknown");
      if (payload.delete) {
        this.removeMember(topic, actorId);
        await this.publishTopicRecord("leave", topic, actorId);
        if (this.localMembers(topic).length === 0) {
          this.topicKeys.delete(topic);
        }
      } else {
        if (typeof payload.key === "string" && payload.key) {
          this.topicKeys.set(topic, payload.key);
        }
        this.addMember(topic, actorId);
        await this.publishTopicRecord("join", topic, actorId);
      }
    },
    ATTACHPROXY: (
      payload: { actorId: ActorId; transport: string; endpoint: unknown },
    ) =>
      this.connectProxy(payload.actorId, payload.transport, payload.endpoint),
    DETACHPROXY: (payload: { actorId: ActorId }) =>
      this.detachProxy(payload.actorId),
    // Local transports between actors and the non-shareable System proto-actor (main thread).
    TRANSPORTOFFER: (payload: TransportOffer) => handleTransportOffer(payload),
    TRANSPORTSIGNAL: (payload: { id: string; data: unknown }) =>
      handleTransportSignal(payload),
    TRANSPORTCANCEL: (payload: { id: string; reason?: string }) =>
      handleTransportCancel(payload),
  };

  setRootActor(
    actorId: ActorId,
    startType = "MAIN",
    startPayload: unknown = null,
  ): void {
    const actor = PostalService.actors.get(actorId);
    if (!actor?.actorname) {
      throw new Error(
        `Cannot set root actor without local creation metadata: ${actorId}`,
      );
    }
    PostalService.rootActor = {
      actorId,
      actorname: actor.actorname,
      base: actor.base,
      workerKind: actor.workerKind,
      startType,
      startPayload,
    };
  }

  getRootActorId(): ActorId | null {
    return PostalService.rootActor?.actorId ?? null;
  }

  async add(
    address: string,
    base?: string | URL,
    actorId?: ActorId,
    workerKind?: WorkerKind,
    options?: { ownerActorId?: ActorId },
  ): Promise<ActorId> {
    this.assertOpen(`create ${address}`);
    const creation = this.create(address, base, actorId, workerKind, options);
    this.creating.add(creation);
    try {
      return await creation;
    } finally {
      this.creating.delete(creation);
    }
  }

  private closing = false;
  /** Actors being created: not in `actors` yet, but their code may already run. */
  private readonly creating = new Set<Promise<ActorId>>();

  private assertOpen(action: string): void {
    if (this.closing) throw new Error(`Cannot ${action}: this process is shutting down`);
  }

  private async create(
    address: string,
    base?: string | URL,
    actorId?: ActorId,
    workerKind?: WorkerKind,
    options?: { ownerActorId?: ActorId },
  ): Promise<ActorId> {
    postalLog.debug("creating actor {address}", { address, workerKind });
    // Resolve relative to Deno.cwd()

    let workerUrl: string;
    if (typeof Deno !== "undefined") {
      workerUrl = new URL(address, base ?? `file://${Deno.cwd()}/`).href;
    } else {
      const baseUrl = globalThis.location.href.substring(
        0,
        globalThis.location.href.lastIndexOf("/") + 1,
      );
      workerUrl = new URL(address, baseUrl).href;
    }

    const WorkerImpl = this.resolveWorkerClass(workerKind);
    const worker = new WorkerImpl(workerUrl, {
      name: address,
      type: "module",
    });
    worker.onmessage = (event: MessageEvent<Message>) =>
      this.OnMessage(event.data);
    // A worker that fails before it is ready fails its creation too, instead of timing out.
    let rejectCreation: ((error: Error) => void) | null = null;
    const creationFailed = new Promise<never>((_, reject) => {
      rejectCreation = reject;
    });
    creationFailed.catch(() => {});
    let createdId: ActorId | null = null;
    worker.onerror = (event) => {
      rejectCreation?.(
        new Error(`Actor ${address} failed while starting: ${event.message}`),
      );
      PostalService.onActorWorkerError?.(event, workerUrl);
      // An error that reaches the host ends the worker: forget it and tell the others.
      if (createdId && PostalService.actors.get(createdId)?.worker === worker) {
        void this.forgetDeadWorker(createdId);
      }
    };
    worker.onmessageerror = () =>
      PostalService.onActorWorkerError?.(
        new ErrorEvent("messageerror", {
          message: "Actor worker message error",
        }),
      );

    const callbackKey = Symbol(`actor-creation:${crypto.randomUUID()}`);
    const actorSignal = new Signal<ActorId>();
    this.callbackMap.set(callbackKey, actorSignal);

    // Let a native module worker complete its first initialization turn before
    // delivering INIT. IrohWebWorker previously introduced this microtask delay
    // implicitly; keeping it here preserves native workers without the wrapper.
    await Promise.resolve();
    worker.postMessage({
      address: { fm: System, to: "WORKER" },
      type: "INIT",
      payload: {
        callbackKey: callbackKey.toString(),
        processId: localLocality().process,
        originalPayload: null,
        actorId,
      },
    });

    let id: ActorId;
    try {
      id = await Promise.race([
        actorSignal.wait(),
        creationFailed,
        new Promise<never>((_, reject) => {
          setTimeout(
            () =>
              reject(
                new Error(
                  `Timed out creating actor ${address} after ${ACTOR_CREATION_TIMEOUT_MS}ms`,
                ),
              ),
            ACTOR_CREATION_TIMEOUT_MS,
          );
        }),
      ]);
    } catch (error) {
      worker.terminate();
      throw error;
    } finally {
      rejectCreation = null;
      this.callbackMap.delete(callbackKey);
    }

    postalLog.debug("created actor {actorId}", { actorId: id, address, workerKind });
    PostalService.actors.set(id, {
      worker,
      workerKind,
      actorname: address,
      base,
      workerUrl,
      createdAt: Date.now(),
      reloadCount: 0,
      ...(options?.ownerActorId ? { ownerActorId: options.ownerActorId } : {}),
    });
    createdId = id;
    // Also runs for the replacement a reload creates, which re-reads its graph.
    if (this.hot) void this.hot.track(id);
    return id;
  }

  private hot: import("./HotReload.ts").HotReload | null = null;

  /**
   * Reloads local actors in place when files in their module graph change (Deno
   * only; see `HotReload.ts`). Actors opt in by defining `__SNAPSHOT__`.
   */
  async enableHotReload(
    options?: import("./HotReload.ts").HotReloadOptions,
  ): Promise<import("./HotReload.ts").HotReload> {
    if (this.hot) return this.hot;
    const { HotReload } = await import("./HotReload.ts");
    const hot = new HotReload(this, options);
    this.hot = hot;
    await hot.start();
    return hot;
  }

  /** Actors this process created and owns (not external proxies). */
  localActors(): Map<ActorId, ActorW> {
    return new Map(
      [...PostalService.actors].filter(([, actor]) =>
        actor.ownership !== "external"
      ),
    );
  }

  /** Where actors created from source are written; a temporary folder unless set. */
  actorSourceRoot: string | null = null;

  private async sourceRoot(): Promise<string> {
    return this.actorSourceRoot ??= await Deno.makeTempDir({ prefix: "stageforge-actors-" });
  }

  /**
   * Swaps a local actor to another module under the same id: `__SNAPSHOT__`, shutdown, the new
   * module, `__RESTORE__`. If the new module does not start, or its `__RESTORE__` throws, the old
   * one is started again with the same snapshot and this rejects with the reason.
   */
  async replace(actorId: ActorId, module: string | ActorSource): Promise<ActorInspectInfo> {
    const next = typeof module === "string"
      ? module
      : await writeActorSource(module, await this.sourceRoot());
    return await this.swap(actorId, next);
  }

  async reload(actorId: ActorId): Promise<ActorInspectInfo> {
    return await this.swap(actorId, null);
  }

  /** {@link reload} (`module` null), or {@link replace} with rollback. */
  private async swap(actorId: ActorId, module: string | null): Promise<ActorInspectInfo> {
    this.assertOpen(`reload ${actorId}`);
    const oldActor = PostalService.actors.get(actorId);
    if (oldActor?.hostActorId) throw new Error(`Reload the host of ${actorId}: ${oldActor.hostActorId}`);
    if (oldActor?.ownership === "external") {
      throw new Error(
        `Cannot reload externally owned actor ${actorId}; detach and reattach its proxy`,
      );
    }
    if (!oldActor?.actorname) {
      throw new Error(
        `Cannot reload actor without local creation metadata: ${actorId}`,
      );
    }
    const snapshot = await snapshotActor(this.lifecyclePost, actorId);
    await this.shutdownHostedChildren(actorId, { reason: "host reload" });
    await shutdownActor(this.lifecyclePost, actorId, "reload");
    oldActor.worker.terminate();
    oldActor.ownerWorker?.terminate();
    PostalService.actors.delete(actorId);
    const start = async (actorname: string, base?: string | URL) => {
      const loadedActorId = await this.add(actorname, base, actorId, oldActor.workerKind, {
        ownerActorId: oldActor.ownerActorId,
      });
      if (loadedActorId !== actorId) {
        throw new Error(
          `Reloaded actor returned unexpected id ${loadedActorId}; expected ${actorId}`,
        );
      }
    };
    if (module === null) {
      await start(oldActor.actorname, oldActor.base);
      await restoreActor(this.lifecyclePost, actorId, snapshot);
    } else {
      try {
        await start(module);
        await restoreActor(this.lifecyclePost, actorId, snapshot, { strict: true });
      } catch (error) {
        const failed = PostalService.actors.get(actorId);
        if (failed) {
          await this.shutdownHostedChildren(actorId, { bestEffort: true, reason: "rollback" });
          await shutdownActor(this.lifecyclePost, actorId, "rollback", { bestEffort: true });
          failed.worker.terminate();
          PostalService.actors.delete(actorId);
        }
        await start(oldActor.actorname, oldActor.base);
        await restoreActor(this.lifecyclePost, actorId, snapshot);
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`the previous version of ${actorId} is running again: ${reason}`, {
          cause: error,
        });
      }
    }
    const nextActor = PostalService.actors.get(actorId)!;
    nextActor.createdAt = oldActor.createdAt;
    nextActor.reloadedAt = Date.now();
    nextActor.reloadCount = (oldActor.reloadCount ?? 0) + 1;
    return inspectActors(PostalService.actors).find((actor) =>
      actor.actorId === actorId
    )!;
  }

  async reboot(payload: RebootPayload | null): Promise<RootActorConfig> {
    if (PostalService.rebootInProgress) {
      if (PostalService.rootActor) return PostalService.rootActor;
      throw new Error(
        "Cannot reboot: reboot already in progress and no root actor is registered",
      );
    }
    PostalService.rebootInProgress = true;
    try {
      return await rebootActorGraph({
        actors: PostalService.actors,
        rootActor: PostalService.rootActor,
        payload,
        post: this.lifecyclePost,
        add: (actorname, base, workerKind) =>
          this.add(actorname, base, undefined, workerKind),
        clearTopics: () => PostalService.topicRegistry.clear(),
        clearCallbacks: () => this.callbackMap.clear(),
        setRootActor: (config) => {
          PostalService.rootActor = config;
        },
      });
    } finally {
      PostalService.rebootInProgress = false;
    }
  }

  /**
   * Shuts a local actor down: runs its `__SHUTDOWN__` hook, then terminates the
   * worker and forgets it. An external (proxied) actor is only detached. Inside an
   * actor, use `PostMan.shutdown`.
   */
  async shutdown(
    address: ActorId,
    options?: ActorShutdownOptions,
  ): Promise<void> {
    const actor = PostalService.actors.get(address);
    if (!actor) return;
    if (actor.ownership === "external") {
      this.detachProxy(address);
      return;
    }
    await this.shutdownOwnedChildren(address, options);
    if (actor.hostActorId) {
      await shutdownActor(this.lifecyclePost, address, options?.reason ?? "shutdown", {
        closeWorker: false, timeoutMs: options?.timeoutMs, bestEffort: options?.bestEffort,
      });
      await this.PostMessage({ target: actor.hostActorId, type: "FORGET_HOSTED", payload: { actorId: address } }, true);
      PostalService.actors.delete(address);
      this.announceGone(address);
      return;
    }
    await this.shutdownHostedChildren(address, options);
    const terminate = options?.terminate ?? true;
    await shutdownActor(
      this.lifecyclePost,
      address,
      options?.reason ?? "shutdown",
      {
        closeWorker: terminate,
        timeoutMs: options?.timeoutMs,
        bestEffort: options?.bestEffort,
      },
    );
    // A child-process worker (IPCWorker) exposes `finished`. It is its own
    // process: always end it, and wait briefly, so none outlives the host.
    const finished = (actor.worker as { finished?: unknown }).finished;
    const childProcess = finished instanceof Promise;
    if (terminate || childProcess) {
      actor.worker.terminate();
      if (childProcess) {
        await Promise.race([
          finished.catch(() => undefined),
          new Promise((resolve) => setTimeout(resolve, 2_500)),
        ]);
      }
    }
    // An ended child process cannot answer anything again: stop routing to it, so a later call
    // fails fast (see `bounceUnroutable`) instead of waiting on a dead worker.
    if (terminate || childProcess) {
      if (terminate) actor.ownerWorker?.terminate();
      PostalService.actors.delete(address);
      this.announceGone(address);
    }
  }

  /** Stops the actors `ownerActorId` created with `owned: true`, newest first. */
  private async shutdownOwnedChildren(
    ownerActorId: ActorId,
    options?: ActorShutdownOptions,
  ): Promise<void> {
    const owned = [...PostalService.actors].filter(([, actor]) =>
      actor.ownerActorId === ownerActorId
    ).map(([id]) => id).reverse();
    for (const id of owned) await this.shutdown(id, options);
  }

  /**
   * Tells every local actor that `actorId` is gone (`REMOVECONTACT`). Actors that never had it
   * in their addressbook ignore it. Remote peers find out through their keepalive.
   */
  private announceGone(actorId: ActorId): void {
    for (const [other, actor] of PostalService.actors) {
      if (other === actorId || actor.ownership === "external") continue;
      try {
        const sent = this.PostMessage({ target: other, type: "REMOVECONTACT", payload: actorId });
        void Promise.resolve(sent).catch(() => {});
      } catch {
        // Its worker is going away too.
      }
    }
  }

  /**
   * A local worker died without shutting down. Forget it and the identities it hosted, tell the
   * others they are gone, and stop the actors they owned.
   */
  private async forgetDeadWorker(actorId: ActorId): Promise<void> {
    const actor = PostalService.actors.get(actorId);
    if (!actor) return;
    postalLog.warning("actor {actorId} died; removing it", { actorId });
    const gone = [actorId, ...[...PostalService.actors].filter(([, other]) =>
      other.hostActorId === actorId
    ).map(([id]) => id)];
    for (const id of gone) PostalService.actors.delete(id);
    try {
      actor.worker.terminate();
    } catch {
      // Already ended.
    }
    for (const id of gone) this.announceGone(id);
    for (const id of gone) {
      await this.shutdownOwnedChildren(id, { reason: "owner died", bestEffort: true })
        .catch((error) =>
          postalLog.error("stopping actors owned by {actorId} failed: {error}", {
            actorId: id,
            error,
          })
        );
    }
  }

  private async shutdownHostedChildren(hostActorId: ActorId, options?: ActorShutdownOptions): Promise<void> {
    for (const [id, actor] of [...PostalService.actors]) {
      if (actor.hostActorId === hostActorId) await this.shutdown(id, options);
    }
  }

  /**
   * Shuts every local actor down, newest first. Keeps going past failures and throws
   * them together at the end (unless `bestEffort`, which already swallows them).
   *
   * With `final`, for a process about to exit, hot reload stops and no actor can be created from
   * here on. Actors already being created are waited for (up to `timeoutMs`), so they are shut
   * down with the rest.
   */
  async shutdownAll(options?: ActorShutdownOptions & { final?: boolean }): Promise<void> {
    if (options?.final) {
      this.closing = true;
      this.hot?.stop();
      await Promise.race([
        Promise.allSettled([...this.creating]),
        new Promise((resolve) => setTimeout(resolve, options.timeoutMs ?? 5_000)),
      ]);
    }
    const errors: unknown[] = [];
    for (const actorId of [...PostalService.actors.keys()].reverse()) {
      try {
        await this.shutdown(actorId, options);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, "shutdownAll failed");
  }

  /**
   * A callback message for an actor that is gone (already shut down, or never existed) would
   * otherwise be dropped, leaving the caller to wait out its whole timeout. Answer it with an
   * `__actorError` reply instead. Replies themselves are never bounced.
   */
  private bounceUnroutable(message: Message): void {
    if ((message as { reply?: boolean }).reply === true) return;
    const colon = message.type.indexOf(":");
    if (colon <= 0) return;
    const sender = PostalService.actors.get(message.address.fm as ActorId);
    if (!sender) return;
    const baseType = message.type.slice(0, colon);
    try {
      sender.worker.postMessage({
        address: { fm: message.address.to, to: message.address.fm },
        type: message.type,
        reply: true,
        payload: {
          __actorError: {
            message: `actor ${message.address.to} not found`,
            type: baseType,
            event: "actor-not-found",
          },
        },
      });
    } catch {
      // The sender's worker is gone too; nobody is waiting.
    }
  }

  private lifecyclePost = (
    message: { target: string; type: string; payload: unknown },
    cb?: boolean,
  ): unknown => this.PostMessage(message as never, cb as never);

  OnMessage = async (message: Message): Promise<void> => {
    const messageStartTime = PostalService._isPerfLoggingPhysicallyOn
      ? performance.now()
      : 0;
    let isSystemMessage = false;
    let isRelay = false;
    let processingTimeMs = 0;

    // Store original sender for logging before it's potentially modified by runFunctions
    const originalSender = message.address.fm;
    PostalService.lastSender = originalSender; // Keep this for TOPICUPDATE logic

    postalLog.trace("handleMessage {type} {from} -> {to}", {
      type: message.type,
      from: message.address.fm,
      to: message.address.to,
    });
    const addresses = Array.isArray(message.address.to)
      ? message.address.to
      : [message.address.to];

    const rawTransfer = (message as Record<string, unknown>).transfer;
    if (
      addresses.length > 1 && Array.isArray(rawTransfer) &&
      rawTransfer.length > 0
    ) {
      throw new Error(
        "PostalService relay: transfer is not supported when addressing multiple actors",
      );
    }

    for (const address of addresses) {
      const singleMessageStartTime = PostalService._isPerfLoggingPhysicallyOn
        ? performance.now()
        : 0;
      // Create a shallow copy for modification to avoid altering the original message object for subsequent loops/logs
      const currentMessage = {
        ...message,
        address: { ...message.address, to: address },
      };

      if (currentMessage.address.to === System) {
        isSystemMessage = true;
        await runFunctions(currentMessage, this.functions, this);
      } else {
        isRelay = true;
        const actor = PostalService.actors.get(
          currentMessage.address.to as ActorId,
        );
        if (actor) {
          const cloneMessage = resolveActorRefsForClone(currentMessage);
          // Ports a worker transferred arrive in `transfer` (see shared.ts PostMessage).
          const transfer = popTransferForPost(
            cloneMessage as Record<string, unknown>,
          );
          actor.worker.postMessage(cloneMessage, transfer ?? []);
        } else {
          postalLog.warning("actor not found for message relay: {to}", {
            to: currentMessage.address.to,
            from: originalSender,
            type: currentMessage.type,
          });
          this.bounceUnroutable(currentMessage as Message);
        }
      }

      if (PostalService._isPerfLoggingPhysicallyOn) {
        const singleMessageEndTime = performance.now();
        processingTimeMs = singleMessageEndTime - singleMessageStartTime;

        if (PostalService.messageTimings.length >= PostalService.MAX_TIMINGS) {
          PostalService.messageTimings.shift();
        }
        const perfEntry: PerfData = {
          type: "MessageProcessed",
          messageType: String(currentMessage.type).split(":")[0],
          from: originalSender,
          to: currentMessage.address.to,
          durationMs: parseFloat(processingTimeMs.toFixed(3)),
          timestamp: Date.now(),
          system: isSystemMessage,
          relay: isRelay,
        };
        PostalService.messageTimings.push(perfEntry);
        PostalService.currentPeriodPerfData.push(perfEntry);
        if (processingTimeMs > PostalService.perfLogConsoleThresholdMs) {
          perfLog.debug("slow message {messageType} ({durationMs}ms)", { ...perfEntry });
        }
      }
    }
  };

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
    if (message.payload === undefined) {
      message = { ...message, payload: null };
    }
    const perfLogStartTime = PostalService._isPerfLoggingPhysicallyOn
      ? performance.now()
      : 0;
    const actualTarget = Array.isArray(message.target)
      ? message.target.map((target) => resolveActorId(target))
      : resolveActorId(message.target); // or however target is determined
    if (Array.isArray(actualTarget)) {
      if (cb) {
        return Promise.reject(
          new Error("Cannot use callback with multiple targets"),
        );
      }
      for (const target of actualTarget) {
        this.PostMessage({ ...message, target } as MessageFrom<T>);
      }
      return;
    }
    const actor = PostalService.actors.get(actualTarget as ActorId);

    if (actor) {
      if (cb && typeof PostMessage === "function") {
        const result = PostMessage(message as any, true, this);
        if (PostalService._isPerfLoggingPhysicallyOn) {
          const perfLogEndTime = performance.now();
          const duration = parseFloat(
            (perfLogEndTime - perfLogStartTime).toFixed(3),
          );
          const perfEntry: PerfData = {
            type: "PostalServiceSyncSend",
            messageType: String(message.type).split(":")[0],
            from:
              (message as MessageFrom<T> & { address?: { fm: string } }).address
                ?.fm ??
                perfRouteString(message.target),
            to: perfRouteString(actualTarget as string | string[]),
            durationMs: duration,
            timestamp: Date.now(),
          };
          PostalService.messageTimings.push(perfEntry);
          if (PostalService.messageTimings.length > PostalService.MAX_TIMINGS) {
            PostalService.messageTimings.shift();
          }
          PostalService.currentPeriodPerfData.push(perfEntry);
          if (duration > PostalService.perfLogConsoleThresholdMs) {
            perfLog.debug("slow sync send {messageType} ({durationMs}ms)", { ...perfEntry });
          }
        }
        return result;
      } else {
        const cloneMessage = resolveActorRefsForClone(
          StandardizeAddress(message as never, this),
        );
        const transfer = popTransferForPost(
          cloneMessage as Record<string, unknown>,
        );
        actor.worker.postMessage(cloneMessage, transfer ?? []);
        if (PostalService._isPerfLoggingPhysicallyOn) {
          const perfLogEndTime = performance.now();
          const duration = parseFloat(
            (perfLogEndTime - perfLogStartTime).toFixed(3),
          );
          const perfEntry: PerfData = {
            type: "PostalServiceAsyncSend",
            messageType: String(message.type).split(":")[0],
            from: perfRouteString(message.target),
            to: perfRouteString(actualTarget as string | string[]),
            durationMs: duration,
            timestamp: Date.now(),
          };
          PostalService.messageTimings.push(perfEntry);
          if (PostalService.messageTimings.length > PostalService.MAX_TIMINGS) {
            PostalService.messageTimings.shift();
          }
          PostalService.currentPeriodPerfData.push(perfEntry);
          if (duration > PostalService.perfLogConsoleThresholdMs) {
            perfLog.debug("slow sync send {messageType} ({durationMs}ms)", { ...perfEntry });
          }
        }
      }
    } else {
      postalLog.warning("actor not found for PostalService.PostMessage: {target}", {
        target: actualTarget,
        type: message.type,
      });
      if (cb) {
        return Promise.reject(new Error(`Actor not found: ${actualTarget}`));
      }
    }
  }

  //#endregion
}
