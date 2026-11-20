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
import { LogChannel } from "@mommysgoodpuppy/logchannel";
import { SignalingClient, type TopicRecord } from "./SignalingClient.ts";
import {
  type Carrier,
  LINK_PURPOSE,
  type LinkCarrierKind,
  type LinkHost,
  PeerLink,
} from "./Link.ts";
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
  private readonly linkCarriers = new Map<string, LinkCarrierKind>();
  private readonly carrierEndpoints = new Map<string, Promise<unknown>>();
  private readonly dialing = new Map<ActorId, Promise<PeerLink>>();
  private readonly reannounced = new Set<string>();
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
  async link(
    carrier: Carrier,
    options: { dialed?: boolean } = {},
  ): Promise<PeerLink> {
    const link = new PeerLink(this.linkHost, carrier, options);
    this.peerLinks.add(link);
    await link.ready();
    void link.closed.then(() => this.rehomeRoutes(link));
    return this.dedupe(link);
  }

  /**
   * Two hubs that dial each other at once end up with two links. Both sides keep the one dialed
   * by the smaller hub id (an undialed link first), so they agree without talking.
   */
  private dedupe(link: PeerLink): PeerLink {
    const same = this.links().filter((l) => l.remoteHub === link.remoteHub);
    if (same.length < 2) return link;
    const key = (l: PeerLink) => l.dialer ?? "";
    const keep = same.reduce((best, l) => key(l) < key(best) ? l : best);
    for (const other of same) {
      if (other !== keep) other.close("duplicate link");
    }
    return keep;
  }

  /** Routes of a closed link move to another link to the same hub, if there is one. */
  private rehomeRoutes(closed: PeerLink): void {
    const next = this.links().find((l) =>
      l !== closed && l.remoteHub === closed.remoteHub
    );
    if (!next) return;
    for (const id of closed.lastRoutes) next.attach(id);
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
    this.signalingClient.onRecord = (record) =>
      void this.onTopicRecord(record).catch((error) =>
        LogChannel.log("postalservice", "topic record failed:", error)
      );
    void this.signalingClient.connect();
  }

  /**
   * Make this hub reachable through `kind` for topic peers. `publishable` kinds put their
   * endpoint in public topic records, so only register as publishable what is safe to publish
   * (an iroh node id), never a URL that needs a secret.
   */
  registerLinkCarrier(kind: LinkCarrierKind): this {
    this.linkCarriers.set(kind.kind, kind);
    return this;
  }

  /** Endpoints of the publishable carriers that started; one that fails is left out. */
  private async publishedRoutes(): Promise<TopicRecord["routes"]> {
    const routes = await Promise.all(
      [...this.linkCarriers.values()].filter((kind) => kind.publishable).map(
        async (kind) => {
          let endpoint = this.carrierEndpoints.get(kind.kind);
          if (!endpoint) {
            endpoint = kind.listen((carrier) =>
              void this.link(carrier).catch((error) =>
                LogChannel.log("postalservice", "incoming link failed:", error)
              )
            );
            this.carrierEndpoints.set(kind.kind, endpoint);
          }
          try {
            return { transport: kind.kind, endpoint: await endpoint };
          } catch (error) {
            // Retry on the next join rather than caching the failure.
            this.carrierEndpoints.delete(kind.kind);
            console.error(
              `[stageforge] link carrier ${kind.kind} unavailable:`,
              error instanceof Error ? error.message : error,
            );
            return null;
          }
        },
      ),
    );
    return routes.filter((route) => route !== null);
  }

  /** The link to `hub`, dialing one of its published routes if there is none yet. */
  private linkToHub(
    hub: ActorId,
    routes: TopicRecord["routes"],
  ): Promise<PeerLink> {
    const existing = this.links().find((link) => link.remoteHub === hub);
    if (existing) return Promise.resolve(existing);
    let dialing = this.dialing.get(hub);
    if (dialing) return dialing;
    dialing = (async () => {
      const errors: string[] = [];
      for (const route of routes) {
        const kind = this.linkCarriers.get(route.transport);
        if (!kind) continue;
        try {
          return await this.link(await kind.connect(route.endpoint), {
            dialed: true,
          });
        } catch (error) {
          errors.push(`${route.transport}: ${String(error)}`);
        }
      }
      throw new Error(
        `Cannot reach hub ${hub}${
          errors.length ? ` (${errors.join("; ")})` : ": no usable route"
        }`,
      );
    })().finally(() => this.dialing.delete(hub));
    this.dialing.set(hub, dialing);
    return dialing;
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

  /** Add a member and tell the local members about it (remote hubs tell their own). */
  private addMember(topic: TopicName, member: ActorId): void {
    let members = PostalService.topicRegistry.get(topic);
    if (!members) PostalService.topicRegistry.set(topic, members = new Set());
    if (members.has(member)) return;
    members.add(member);
    const local = this.isLocal(member);
    for (const other of members) {
      if (other === member) continue;
      if (this.isLocal(other)) {
        this.PostMessage({ target: other, type: "ADDCONTACT", payload: member });
      }
      if (local) {
        this.PostMessage({ target: member, type: "ADDCONTACT", payload: other });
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

  /** A record from the topic server: link to the joining actor's hub and introduce members. */
  private async onTopicRecord(record: TopicRecord): Promise<void> {
    if (record.hub === this.id) return;
    const topic = createTopicName(record.topic);
    if (record.type === "leave") {
      this.removeMember(topic, record.actorId);
      return;
    }
    if (this.localMembers(topic).length === 0) return;
    const reachable = this.links().some((l) => l.remoteHub === record.hub) ||
      record.routes.some((route) => this.linkCarriers.has(route.transport));
    if (!reachable) {
      // A hub we cannot dial (a browser publishes no routes) can still dial us, but only if it
      // hears our members: they joined before it was listening. Say it once more, once per hub.
      const key = `${record.hub}|${topic}`;
      if (!this.reannounced.has(key)) {
        this.reannounced.add(key);
        await this.reannounce(topic);
      }
      return;
    }
    const link = await this.linkToHub(record.hub, record.routes);
    link.attach(record.actorId);
    this.addMember(topic, record.actorId);
    await this.introduce(link, topic);
  }

  private async reannounce(topic: TopicName): Promise<void> {
    if (!this.signalingClient) return;
    const routes = await this.publishedRoutes();
    if (routes.length === 0) return;
    for (const actorId of this.localMembers(topic)) {
      this.signalingClient.publish({
        type: "join",
        topic,
        actorId,
        hub: this.id,
        routes,
      });
    }
  }

  /** Exchange a topic's local members with the hub at the other end of `link`. */
  private async introduce(link: PeerLink, topic: TopicName): Promise<void> {
    const theirs = await this.transportEndpoint().post<ActorId[]>(
      link.remoteHub!,
      "TOPICINTRO",
      { topic, actors: this.localMembers(topic) },
    );
    for (const actor of theirs) {
      link.attach(actor);
      this.addMember(topic, actor);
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
      const topic = payload.name;
      const actorId = PostalService.lastSender as ActorId;
      if (!actorId) throw new Error("Cannot update topic: sender ID unknown");
      if (payload.delete) this.removeMember(topic, actorId);
      else this.addMember(topic, actorId);
      if (this.signalingClient) {
        this.signalingClient.publish({
          type: payload.delete ? "leave" : "join",
          topic,
          actorId,
          hub: this.id,
          routes: payload.delete ? [] : await this.publishedRoutes(),
        });
      }
    },
    /** A linked hub introduces its members of a topic; we answer with ours. */
    TOPICINTRO: (payload: { topic: TopicName; actors: ActorId[] }) => {
      const from = PostalService.lastSender;
      const link = this.links().find((l) => l.remoteHub === from);
      if (!link) throw new Error(`TOPICINTRO from unlinked hub ${from}`);
      const ours = this.localMembers(payload.topic);
      for (const actor of payload.actors) {
        link.attach(actor);
        this.addMember(payload.topic, actor);
      }
      return ours;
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

}
