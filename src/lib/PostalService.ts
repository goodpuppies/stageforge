import { Signal } from "./Signal.ts";
import {
  type ActorId,
  type ActorW,
  createActorId,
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
import { LogChannel } from "@mommysgoodpuppy/logchannel";
import { SignalingClient } from "./SignalingClient.ts";
import { type Carrier, LINK_PURPOSE, type LinkHost, PeerLink } from "./Link.ts";
import {
  handleTransportCancel,
  handleTransportConnect,
  handleTransportOffer,
  Transport,
  type TransportEndpoint,
  type TransportOffer,
} from "./Transport.ts";
import type { functions as defaultActorApi } from "./DefaultActorFunctions.ts";
import {
  type ActorInspectInfo,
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
const ACTOR_CREATION_TIMEOUT_MS = (() => {
  const configured = Number(Deno.env.get("PETPLAY_ACTOR_CREATION_TIMEOUT_MS"));
  if (Number.isFinite(configured) && configured >= 1_000) return configured;
  // Native Deno workers can spend well over 15 seconds evaluating the initial
  // dependency graph on a cold Linux cache or a busy development machine.
  return 60_000;
})();
interface custompayload {
  actorname: string;
  base?: string | URL;
  worker?: WorkerKind;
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
  public static debugMode = false;
  public static onActorWorkerError?: (event: ErrorEvent) => void;
  private static topicRegistry: Map<TopicName, Set<ActorId>> = new Map();
  private callbackMap: Map<symbol, Signal<any>> = new Map();
  private static WorkerClass: WorkerConstructor = Worker;
  private readonly workerRegistry = new Map<WorkerKind, WorkerConstructor>();
  private readonly proxyRegistry = new Map<string, ProxyTransportFactory>();
  private signalingClient: SignalingClient | null = null;
  private static mainInstance: PostalService | null = null;
  private static rootActor: RootActorConfig | null = null;
  /** This hub's address for other hubs. Locally, `System` still means this hub. */
  readonly id: ActorId = createActorId(`postal@${crypto.randomUUID()}`);
  private readonly peerLinks = new Set<PeerLink>();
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
      LogChannel.log("postalservice", "Performance logging ENABLED.");
      if (PostalService.perfSummaryTimer === null) {
        PostalService.lastPerfSummaryTime = performance.now();
        PostalService.currentPeriodPerfData = [];
        PostalService.perfSummaryTimer = setInterval(
          PostalService.logPerfSummary,
          PostalService.perfSummaryIntervalMs,
        ) as unknown as number;
        LogChannel.log(
          "postalservice",
          `Perf summary timer STARTED with interval ${PostalService.perfSummaryIntervalMs}ms.`,
        );
      } else {
        LogChannel.log(
          "postalservice",
          "Perf summary timer was already running.",
        );
      }
    } else {
      LogChannel.log("postalservice", "Performance logging DISABLED.");
      if (PostalService.perfSummaryTimer !== null) {
        clearInterval(PostalService.perfSummaryTimer);
        PostalService.perfSummaryTimer = null;
        LogChannel.log("postalservice", "Perf summary timer STOPPED.");
        if (PostalService.currentPeriodPerfData.length > 0) {
          LogChannel.log(
            "postalservice",
            "Logging final performance summary data...",
          );
          PostalService.logPerfSummary();
        }
      }
    }
  }

  // Constructor that accepts a custom Worker implementation
  constructor(customWorkerClass?: WorkerConstructor) {
    PostalService.mainInstance = this;
    // A link upgrade negotiated by the far hub arrives as a channel for this purpose.
    Transport.accept(LINK_PURPOSE, (channel) => {
      const link = [...this.peerLinks].find((l) => l.remoteHub === channel.peer);
      if (link) link.adopt(channel);
      else channel.close("no link to that hub");
    });
    if (customWorkerClass) {
      PostalService.WorkerClass = customWorkerClass;
      LogChannel.log("postalservice", "Using custom Worker implementation");
    }
  }

  /** Register an explicitly selectable worker backend for actor creation. */
  registerWorker(kind: WorkerKind, workerClass: WorkerConstructor): this {
    if (kind.trim().length === 0) {
      throw new Error("Worker kind must not be empty");
    }
    this.workerRegistry.set(kind, workerClass);
    return this;
  }

  /**
   * Link this hub to another over `carrier` (see Link.ts). Resolves once both hubs know each
   * other; route remote actors with `link.attach(actorId)`.
   */
  async link(carrier: Carrier): Promise<PeerLink> {
    const link = new PeerLink(this.linkHost, carrier);
    this.peerLinks.add(link);
    await link.ready();
    return link;
  }

  links(): PeerLink[] {
    return [...this.peerLinks];
  }

  /** Negotiate transports as this hub (`Transport.open(peer, { endpoint })`). */
  transportEndpoint(): TransportEndpoint {
    return {
      id: () => this.id,
      post: <T>(
        target: ActorId,
        type: string,
        payload: unknown,
        transfer?: Transferable[],
      ) =>
        PostMessage(
          {
            address: { fm: this.id, to: target },
            type,
            payload,
            ...(transfer?.length ? { transfer } : {}),
          } as Message,
          true,
          this,
        ) as Promise<T>,
    };
  }

  private readonly linkHost: LinkHost = {
    id: this.id,
    transportEndpoint: () => this.transportEndpoint(),
    hasRoute: (actorId) => PostalService.actors.has(actorId),
    attachProxy: (actorId, worker, metadata) =>
      this.attachProxy(actorId, worker, metadata),
    detachProxy: (actorId) =>
      PostalService.actors.get(actorId)?.ownership === "external"
        ? this.detachProxy(actorId)
        : false,
    deliver: (message) => this.OnMessage(message),
    forgetLink: (link) => this.peerLinks.delete(link),
  };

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

  /** Remove an external route without sending SHUTDOWN/INIT or changing remote state. */
  detachProxy(actorId: ActorId): boolean {
    const actor = PostalService.actors.get(actorId);
    if (!actor) return false;
    if (actor.ownership !== "external") {
      throw new Error(`Actor is locally owned: ${actorId}`);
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
      LogChannel.log("postalperfsummary", {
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

    LogChannel.log("postalperfsummary", {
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

  //#region signaling
  /**
   * Initialize the signaling client
   * @param serverUrl The WebSocket URL of the signaling server
   */
  initSignalingClient(serverUrl: string): void {
    LogChannel.log("initSignalingClient", serverUrl);
    this.signalingClient = new SignalingClient(serverUrl);

    // Connect to the signaling server
    try {
      this.signalingClient.connect();
    } catch (error) {
      LogChannel.log(
        "postalservice",
        "Failed to connect to signaling server:",
        error,
      );
    }
  }

  //#endregion

  //#region postalservice core

  public functions: GenericActorFunctions = {
    CREATE: async (payload: custompayload) => {
      const id = await this.add(
        payload.actorname,
        payload.base,
        undefined,
        payload.worker,
      );
      LogChannel.log(
        "postalserviceCreate",
        "created actor id: ",
        id,
        "sending back to creator",
      );
      return id;
    },
    INSPECT: (_payload: null): ActorInspectInfo[] =>
      inspectActors(PostalService.actors),
    RELOAD: async (payload: ReloadPayload): Promise<ActorInspectInfo> => {
      return await this.reload(payload.actorId);
    },
    REBOOT: async (payload: RebootPayload | null): Promise<RootActorConfig> => {
      return await this.reboot(payload ?? null);
    },
    LOADED: (payload: { actorId: ActorId; callbackKey: string }) => {
      LogChannel.log(
        "postalservice",
        "new actor loaded, id: ",
        payload.actorId,
      );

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
    MURDER: async (payload: ActorId) => {
      await this.murder(payload);
    },
    TOPICUPDATE: async (payload: { delete: boolean; name: TopicName }) => {
      const delmode = payload.delete;
      const topic = payload.name;

      // Identify the actor performing the update
      const actorId = PostalService.lastSender as ActorId;
      if (!actorId) throw new Error("Cannot update topic: sender ID unknown");

      // Update the registry and optionally handle signaling
      if (delmode) {
        PostalService.topicRegistry.get(topic)?.delete(actorId);
        if (this.signalingClient) {
          this.signalingClient.leaveTopic(actorId, topic);
        }
      } else {
        if (!PostalService.topicRegistry.has(topic)) {
          PostalService.topicRegistry.set(topic, new Set());
        }
        const registrySet = PostalService.topicRegistry.get(topic)!;
        if (!registrySet.has(actorId)) {
          registrySet.add(actorId);
          if (PostalService.debugMode) {
            // When in debug, skip local discovery to test signaling only
            LogChannel.debug(
              "postalservice",
              `skipping local discovery for topic ${topic}`,
            );
            LogChannel.debug(
              "postalservice",
              `force creating local proxy for ${actorId}`,
            );
            const node = await this.getActorRemoteInfo(actorId);
            this.createProxyActor(actorId, node.nodeId!, true);
          }
          if (this.signalingClient) {
            const info = await this.getActorRemoteInfo(actorId);
            if (!info.nodeId) {
              throw new Error("Cannot subscribe to topic: nodeId unknown");
            }
            this.signalingRegister(actorId, topic, info.nodeId);
          }
        } else {
          console.log("topics not aware of actor");
        }
      }

      // Propagate contact updates only when not in debug mode
      if (!PostalService.debugMode) {
        const topicSet = PostalService.topicRegistry.get(topic);
        if (!topicSet) throw new Error(`Topic ${topic} not found in registry`);
        this.doTopicUpdate(topicSet, actorId, delmode);
      }
    },
    // Hub-to-hub transport negotiation (link upgrades); see Transport.ts and Link.ts.
    TRANSPORTOFFER: (payload: TransportOffer) => handleTransportOffer(payload),
    TRANSPORTCONNECT: (payload: { id: string; descriptor: unknown }) =>
      handleTransportConnect(payload),
    TRANSPORTCANCEL: (payload: { id: string }) => handleTransportCancel(payload),
    /** The far hub asks this one, as the leader, to upgrade their link. */
    LINKUPGRADE: async (
      payload: { kinds?: string[]; params?: Record<string, unknown> } | null,
    ) => {
      const from = PostalService.lastSender;
      const link = [...this.peerLinks].find((l) => l.remoteHub === from);
      if (!link) throw new Error(`No link to ${from}`);
      await link.upgrade({ kinds: payload?.kinds, params: payload?.params });
      return true;
    },
    ATTACHPROXY: (
      payload: { actorId: ActorId; transport: string; endpoint: unknown },
    ) =>
      this.connectProxy(payload.actorId, payload.transport, payload.endpoint),
    DETACHPROXY: (payload: { actorId: ActorId }) =>
      this.detachProxy(payload.actorId),
    ADDREMOTE: (
      payload: {
        actorId: ActorId;
        topic: TopicName;
        nodeId?: string;
        nodeid?: string;
      },
    ) => {
      console.log("ADDREMOTE");
      const { actorId, topic } = payload;
      const nodeId = payload.nodeId ?? payload.nodeid;
      if (!nodeId) throw new Error("Missing Iroh node ID");
      if (!PostalService.actors.has(actorId)) {
        LogChannel.log(
          "postalservice",
          `addremote: Creating proxy for remote actor ${actorId} @ ${nodeId}`,
        );
        this.createProxyActor(actorId, nodeId, false);
        PostalService.topicRegistry.get(topic)?.add(actorId);
      } else {
        LogChannel.log(
          "postalservice",
          "addremote: remote actor already exists",
        );
      }
      return true;
    },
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
  ): Promise<ActorId> {
    LogChannel.log("postalserviceCreate", "creating", address);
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
    worker.onerror = (event) => PostalService.onActorWorkerError?.(event);
    worker.onmessageerror = () =>
      PostalService.onActorWorkerError?.(
        new ErrorEvent("messageerror", {
          message: "Actor worker message error",
        }),
      );

    const callbackKey = Symbol("actor-creation");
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
        originalPayload: null,
        actorId,
      },
    });

    let id: ActorId;
    try {
      id = await Promise.race([
        actorSignal.wait(),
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
      this.callbackMap.delete(callbackKey);
    }

    LogChannel.log("postalserviceCreate", "created", id);
    PostalService.actors.set(id, {
      worker,
      workerKind,
      actorname: address,
      base,
      workerUrl,
      createdAt: Date.now(),
      reloadCount: 0,
    });
    return id;
  }

  async reload(actorId: ActorId): Promise<ActorInspectInfo> {
    const oldActor = PostalService.actors.get(actorId);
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
    await shutdownActor(this.lifecyclePost, actorId, "reload");
    oldActor.worker.terminate();
    oldActor.ownerWorker?.terminate();
    PostalService.actors.delete(actorId);
    const loadedActorId = await this.add(
      oldActor.actorname,
      oldActor.base,
      actorId,
      oldActor.workerKind,
    );
    if (loadedActorId !== actorId) {
      throw new Error(
        `Reloaded actor returned unexpected id ${loadedActorId}; expected ${actorId}`,
      );
    }
    const nextActor = PostalService.actors.get(actorId)!;
    nextActor.createdAt = oldActor.createdAt;
    nextActor.reloadedAt = Date.now();
    nextActor.reloadCount = (oldActor.reloadCount ?? 0) + 1;
    await restoreActor(this.lifecyclePost, actorId, snapshot);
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

  async murder(address: ActorId): Promise<void> {
    const actor = PostalService.actors.get(address);
    if (actor?.ownership === "external") {
      this.detachProxy(address);
      return;
    }
    if (actor) {
      await shutdownActor(this.lifecyclePost, address, "murder");
      actor.worker.terminate();
      actor.ownerWorker?.terminate();
      PostalService.actors.delete(address);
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

    LogChannel.log(
      "postalserviceOnMessage",
      "postalService handleMessage",
      message,
    );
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

      if (
        currentMessage.address.to === System ||
        currentMessage.address.to === this.id
      ) {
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
          LogChannel.log(
            "postalservice",
            "Error: Actor not found for message relay:",
            currentMessage.address.to,
          );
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
          LogChannel.log("postalperf", perfEntry);
        }
      }
    }
  };

  PostMessage<
    T extends Record<string, (payload: any) => any>,
  >(message: MessageFrom<T>, cb: true): Promise<ReturnFrom<T, typeof message>>;
  PostMessage<
    T extends Record<string, (payload: any) => any>,
  >(message: MessageFrom<T>, cb?: false | undefined): void;
  // Implementation
  PostMessage<
    T extends Record<string, (payload: any) => any>,
  >(message: MessageFrom<T>, cb?: boolean): any {
    const perfLogStartTime = PostalService._isPerfLoggingPhysicallyOn
      ? performance.now()
      : 0;
    const actualTarget = Array.isArray(message.target)
      ? message.target.map((target) => resolveActorId(target))
      : resolveActorId(message.target); // or however target is determined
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
            LogChannel.log("postalperf", perfEntry);
          }
        }
        return result;
      } else {
        const cloneMessage = resolveActorRefsForClone(message);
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
            LogChannel.log("postalperf", perfEntry);
          }
        }
      }
    } else {
      LogChannel.log(
        "postalservice",
        "Error: Actor not found for PostalService.PostMessage:",
        actualTarget,
      );
      if (cb) {
        return Promise.reject(new Error(`Actor not found: ${actualTarget}`));
      }
    }
  }

  //#endregion
  private doTopicUpdate(
    topicSet: Set<ActorId>,
    updater: ActorId,
    delmode: boolean,
  ) {
    if (PostalService.debugMode) {
      return;
    }
    for (const actorId of topicSet) {
      if (actorId === updater) continue;
      const type = delmode ? "REMOVECONTACT" : "ADDCONTACT";
      this.PostMessage({ target: actorId, type, payload: updater });
      this.PostMessage({ target: updater, type, payload: actorId });
    }
  }

  private async getActorRemoteInfo(
    actorId: ActorId,
  ): Promise<{ isRemote: boolean; nodeId?: string }> {
    const actor = PostalService.actors.get(actorId);
    if (!actor) return { isRemote: false };

    let isRemote = false;
    try {
      isRemote = (actor.worker as any).isRemote === true ||
        (actor.worker as any).constructor.name === "IrohWebWorker";
    } catch {
      isRemote = false;
    }

    let nodeId: string | undefined;
    if (typeof (actor.worker as any).getIrohAddr === "function") {
      try {
        const addr = await (actor.worker as any).getIrohAddr();
        nodeId = addr.nodeId;
      } catch {
        LogChannel.log("postalservice", `Failed to get nodeId for ${actorId}`);
      }
    }

    return { isRemote, nodeId };
  }

  private signalingRegister(
    localActorId: ActorId,
    topic: TopicName,
    nodeId: string,
  ) {
    if (!this.signalingClient) return;
    this.signalingClient.joinTopic(localActorId, topic, nodeId);

    this.signalingClient.onJoinTopic(topic, (remoteActorId, remoteNodeId) => {
      if (!remoteNodeId) {
        throw new Error("signaling msg didnt have nodeid, idk");
      }
      if (remoteNodeId && !PostalService.actors.has(remoteActorId)) {
        LogChannel.log(
          "postalservice",
          `signaling: Creating proxy for remote actor ${remoteActorId}`,
        );
        this.createProxyActor(remoteActorId, remoteNodeId, false);
        PostalService.topicRegistry.get(topic)?.add(remoteActorId);
      }
      PostalService.topicRegistry.get(topic)?.forEach(async (localActorId) => {
        if (localActorId === remoteActorId) return;
        this.PostMessage<typeof defaultActorApi>({
          target: localActorId,
          type: "ADDCONTACTNODE",
          payload: {
            actorId: remoteActorId,
            topic: topic,
            nodeid: remoteNodeId,
          },
        });
        const localnodeid = await this.getActorRemoteInfo(localActorId);
        if (!localnodeid.isRemote) {
          throw new Error("this actor should have an irohnode but doesn't");
        }
        this.PostMessage<typeof defaultActorApi>({
          target: remoteActorId,
          type: "ADDCONTACTNODE",
          payload: {
            actorId: localActorId,
            topic: topic,
            nodeid: localnodeid.nodeId!,
          },
        });
      });
    });
  }

  /**
   * Create a proxy actor (local or remote)
   */
  private createProxyActor(
    actorId: ActorId,
    nodeId: string,
    local: boolean,
  ) {
    const previous = PostalService.actors.get(actorId);
    if (local && !previous) throw new Error(`Missing actor ${actorId}`);
    if (!local && previous) {
      throw new Error(`Actor already registered: ${actorId}`);
    }
    //@ts-expect-error Legacy Iroh backend accepts endpoint descriptors as well as script URLs.
    const proxy = new PostalService.WorkerClass({ nodeId }) as Worker;
    if (previous) {
      // Debug routing through Iroh does not transfer ownership of our own local actor.
      previous.ownerWorker ??= previous.worker;
      previous.worker.onmessage = null;
      previous.worker = proxy;
      previous.proxyTransport = "iroh";
      previous.proxyEndpoint = { nodeId };
      proxy.onmessage = (event) => {
        void this.OnMessage(event.data).catch((error) =>
          PostalService.onActorWorkerError?.(
            new ErrorEvent("error", { error, message: String(error) }),
          )
        );
      };
      proxy.onerror = (event) => PostalService.onActorWorkerError?.(event);
      return;
    }
    this.attachProxy(actorId, proxy, {
      transport: "iroh",
      endpoint: { nodeId },
    });
  }
}
