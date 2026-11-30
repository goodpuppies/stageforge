import { LogChannel } from "@mommysgoodpuppy/logchannel";
import type { ActorId, ActorW, WorkerKind } from "./types.ts";

export type ActorInspectInfo = {
  hostActorId?: ActorId;
  actorId: ActorId;
  ownership?: "local" | "external";
  proxyTransport?: string;
  proxyEndpoint?: unknown;
  actorname?: string;
  base?: string | URL;
  workerUrl?: string;
  workerKind?: WorkerKind;
  createdAt?: number;
  reloadedAt?: number;
  reloadCount: number;
};

export type RootActorConfig = {
  actorId: ActorId;
  actorname: string;
  base?: string | URL;
  workerKind?: WorkerKind;
  startType: string;
  startPayload: unknown;
};

export type RebootPayload = {
  actorId?: ActorId;
  startType?: string;
  startPayload?: unknown;
};

type Post = (
  message: { target: string; type: string; payload: unknown },
  cb?: boolean,
) => unknown;

const SHUTDOWN_TIMEOUT_MS = 5_000;
const SNAPSHOT_TIMEOUT_MS = 2_000;
const RESTORE_TIMEOUT_MS = 5_000;
const REBOOT_RELEASE_WAIT_MS = 4_000;

function timeout(message: string, ms: number): Promise<never> {
  return new Promise((_, reject) =>
    setTimeout(() => reject(new Error(message)), ms)
  );
}

export function inspectActors(
  actors: Map<ActorId, ActorW>,
): ActorInspectInfo[] {
  return [...actors.entries()].map(([actorId, actor]) => ({
    actorId,
    hostActorId: actor.hostActorId,
    ownership: actor.ownership ?? "local",
    proxyTransport: actor.proxyTransport,
    proxyEndpoint: actor.proxyEndpoint,
    actorname: actor.actorname,
    base: actor.base,
    workerUrl: actor.workerUrl,
    workerKind: actor.workerKind,
    createdAt: actor.createdAt,
    reloadedAt: actor.reloadedAt,
    reloadCount: actor.reloadCount ?? 0,
  }));
}

export type ActorShutdownOptions = {
  /** Passed to the actor's `__SHUTDOWN__` hook (default `"shutdown"`). */
  reason?: string;
  /** Max ms to wait for `__SHUTDOWN__` before timing out (default 5000). */
  timeoutMs?: number;
  /**
   * Terminate the worker and remove it from `PostalService.actors` after the hook finishes
   * (default `true`). Pass `false` for process-exit native teardown where in-process workers
   * stay idle until `Deno.exit` (IPC child processes are still terminated cleanly).
   */
  terminate?: boolean;
  /**
   * When `true`, log and continue (terminating anyway) if the actor's hook fails or
   * times out. By default that throws and leaves the worker alive: forgetting a worker
   * that has not acknowledged native teardown would recreate the FFI lifetime race.
   */
  bestEffort?: boolean;
};

export async function shutdownActor(
  post: Post,
  actorId: ActorId,
  reason: string,
  options?: { closeWorker?: boolean; timeoutMs?: number; bestEffort?: boolean },
): Promise<void> {
  const closeWorker = options?.closeWorker ?? true;
  const timeoutMs = options?.timeoutMs ?? SHUTDOWN_TIMEOUT_MS;
  try {
    LogChannel.log(
      "postalserviceCreate",
      `running shutdown hook for ${actorId} (${reason})`,
    );
    await Promise.race([
      post(
        {
          target: actorId,
          type: closeWorker ? "SHUTDOWN_AND_CLOSE" : "SHUTDOWN",
          payload: { reason },
        },
        true,
      ),
      timeout(`SHUTDOWN timed out for ${actorId}`, timeoutMs),
    ]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    LogChannel.log(
      "postalservice",
      `shutdown hook failed for ${actorId}: ${message}`,
    );
    if (options?.bestEffort) return;
    // Do not replace or forget a worker that has not acknowledged native
    // teardown. Continuing would recreate the FFI lifetime race.
    throw new Error(
      `Actor ${actorId} did not shut down cooperatively: ${message}`,
      {
        cause: error,
      },
    );
  }
}

export async function snapshotActor(
  post: Post,
  actorId: ActorId,
): Promise<unknown> {
  try {
    return await Promise.race([
      post({ target: actorId, type: "SNAPSHOT", payload: null }, true),
      timeout(`SNAPSHOT timed out for ${actorId}`, SNAPSHOT_TIMEOUT_MS),
    ]);
  } catch (error) {
    LogChannel.log(
      "postalservice",
      `snapshot hook failed for ${actorId}: ${
        error instanceof Error ? error.message : error
      }`,
    );
    return null;
  }
}

export async function restoreActor(
  post: Post,
  actorId: ActorId,
  snapshot: unknown,
): Promise<void> {
  if (snapshot == null) return;
  try {
    await Promise.race([
      post({ target: actorId, type: "RESTORE", payload: snapshot }, true),
      timeout(`RESTORE timed out for ${actorId}`, RESTORE_TIMEOUT_MS),
    ]);
  } catch (error) {
    LogChannel.log(
      "postalservice",
      `restore hook failed for ${actorId}: ${
        error instanceof Error ? error.message : error
      }`,
    );
  }
}

export async function rebootActorGraph(options: {
  actors: Map<ActorId, ActorW>;
  rootActor: RootActorConfig | null;
  payload: RebootPayload | null;
  post: Post;
  add: (
    actorname: string,
    base?: string | URL,
    workerKind?: WorkerKind,
  ) => Promise<ActorId>;
  clearTopics: () => void;
  clearCallbacks: () => void;
  setRootActor: (config: RootActorConfig) => void;
}): Promise<RootActorConfig> {
  const { actors, payload, rootActor } = options;
  const rootActorId = payload?.actorId ?? rootActor?.actorId;
  if (!rootActorId) {
    throw new Error("Cannot reboot: no root actor is registered");
  }

  const existing = actors.get(rootActorId);
  const rootConfig = existing?.actorname
    ? {
      actorId: rootActorId,
      actorname: existing.actorname,
      base: existing.base,
      workerKind: existing.workerKind,
      startType: payload?.startType ?? rootActor?.startType ?? "MAIN",
      startPayload: "startPayload" in (payload ?? {})
        ? payload?.startPayload
        : rootActor?.startPayload ?? null,
    }
    : rootActor && rootActorId === rootActor.actorId
    ? {
      ...rootActor,
      startType: payload?.startType ?? rootActor.startType,
      startPayload: "startPayload" in (payload ?? {})
        ? payload?.startPayload
        : rootActor.startPayload,
    }
    : null;
  if (!rootConfig) {
    throw new Error(
      `Cannot reboot: root actor metadata not found for ${rootActorId}`,
    );
  }

  const actorEntries = [...actors.entries()];
  // Dependants are created after the resources they consume. Tear down in the
  // opposite order so native owners outlive all borrowed pointers and loops.
  for (const [actorId, actor] of actorEntries.toReversed()) {
    // A proxy owns only its local connection. Reboot must not shut down the remote actor.
    if (actor.ownership !== "external") {
      await shutdownActor(options.post, actorId, "reboot");
    }
    actor.worker.terminate();
    if (actor.ownership !== "external") actor.ownerWorker?.terminate();
    actor.worker.onmessage = null;
    actor.worker.onerror = null;
    actor.worker.onmessageerror = null;
  }
  actors.clear();
  options.clearTopics();
  options.clearCallbacks();
  await new Promise((resolve) => setTimeout(resolve, REBOOT_RELEASE_WAIT_MS));

  const newRoot = await options.add(
    rootConfig.actorname,
    rootConfig.base,
    rootConfig.workerKind,
  );
  const nextConfig = { ...rootConfig, actorId: newRoot };
  options.setRootActor(nextConfig);
  options.post({
    target: newRoot,
    type: nextConfig.startType,
    payload: nextConfig.startPayload,
  });
  return nextConfig;
}
