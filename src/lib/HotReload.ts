/**
 * Hot reload for local actors and the main process, driven by each module graph (Deno only).
 *
 * `postal.enableHotReload()` resolves every local actor's import graph with
 * `deno info --json`, watches the directories of those files, and when files change:
 *
 * 1. runs `check` if given (for example the project's type check); nothing applies unless
 *    it passes;
 * 2. emits each changed file as Deno would; a file that does not parse applies nothing;
 * 3. patches the new code into every isolate that loaded it, the main process included
 *    (`HotPatch.ts`). Module variables, timers, sockets and child processes survive, and the
 *    actor's `__HOTPATCHED__` runs afterwards;
 * 4. when a patch is refused (top-level code or `__INIT__` changed, or V8 blocks it), reloads
 *    the actor instead (`PostalService.reload`: snapshot, shutdown, recreate with the same id,
 *    restore) if it defines `__SNAPSHOT__`, or else asks it to have itself replaced
 *    (`__HOTREPLACE__`: its owner stops it and makes a new one). Actors with neither, and
 *    refused patches to the main process, are reported as needing a restart.
 *
 * Files whose check or emit failed stay pending: the save that fixes them applies them too.
 */
import { getLogger } from "@logtape/logtape";

const hotLog = getLogger(["stageforge", "hotReload"]);
import type { ActorId } from "./types.ts";
import type { PostalService } from "./PostalService.ts";
import {
  applyPatches,
  denoCompilerOptions,
  emitModule,
  type PatchModule,
  type PatchResult,
} from "./HotPatch.ts";

export type HotReloadOptions = {
  /**
   * Paths containing any of these segments are never watched. Default:
   * `node_modules`, `.git`, `dist`, `tmp`, `_scratch`, `target`.
   */
  excludeSegments?: string[];
  /** Quiet period after the last change before reloading (default 150 ms). */
  debounceMs?: number;
  /** Where status lines go (default `console.log`). */
  log?: (line: string) => void;
  /**
   * A command that must succeed before anything reloads, e.g. the project's type check
   * (`["deno", "task", "check"]`). Runs once per batch of changes; on failure nothing reloads
   * and its output is logged.
   */
  check?: string[];
  /** Compiler options Deno emits with (default: `compilerOptions` of the nearest deno.json). */
  compilerOptions?: Record<string, unknown>;
};

type Graph = { files: Set<string>; error: string | null };

const DEFAULT_EXCLUDE = [
  "node_modules",
  ".git",
  "dist",
  "tmp",
  "_scratch",
  "target",
];

export class HotReload {
  private readonly graphs = new Map<ActorId, Graph>();
  private mainFiles = new Set<string>();
  private watcher: Deno.FsWatcher | null = null;
  private watchedDirs = new Set<string>();
  private pending = new Set<string>();
  /** Saved, but not applied: their check or emit failed. They go with the next save. */
  private held = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;
  private readonly exclude: string[];
  private readonly debounceMs: number;
  private readonly log: (line: string) => void;
  private readonly check: string[] | null;
  private compilerOptions: Record<string, unknown> | null;

  constructor(
    private readonly postal: PostalService,
    options: HotReloadOptions = {},
  ) {
    this.exclude = options.excludeSegments ?? DEFAULT_EXCLUDE;
    this.debounceMs = options.debounceMs ?? 150;
    this.log = options.log ?? ((line) => console.log(line));
    this.check = options.check?.length ? options.check : null;
    this.compilerOptions = options.compilerOptions ?? null;
  }

  /** Resolves the graphs of the main module and every current local actor, then watches. */
  async start(): Promise<void> {
    if (Deno.mainModule.startsWith("file:")) {
      this.mainFiles = (await moduleGraph(Deno.mainModule)).files;
    }
    const ids = [...this.postal.localActors()].map(([id]) => id);
    await Promise.all(ids.map((id) => this.refresh(id)));
    this.rewatch();
    this.log(
      `[hot] watching ${this.watchedDirs.size} directories for ${this.graphs.size} actors`,
    );
  }

  stop(): void {
    this.stopped = true;
    this.watcher?.close();
    this.watcher = null;
    if (this.timer) clearTimeout(this.timer);
  }

  /** (Re)reads one actor's graph; called for new actors and after each reload. */
  async track(actorId: ActorId): Promise<void> {
    await this.refresh(actorId);
    this.rewatch();
  }

  private async refresh(actorId: ActorId): Promise<Graph | null> {
    const url = this.postal.localActors().get(actorId)?.workerUrl;
    if (!url?.startsWith("file:")) return null;
    const graph = await moduleGraph(url);
    // Keep the last good graph while the source does not parse.
    if (!graph.error || !this.graphs.has(actorId)) {
      this.graphs.set(actorId, graph);
    }
    return graph;
  }

  private rewatch(): void {
    if (this.stopped) return;
    const dirs = new Set<string>();
    for (const graph of [...this.graphs.values(), { files: this.mainFiles }]) {
      for (const file of graph.files) {
        if (!this.excluded(file)) dirs.add(dirname(file));
      }
    }
    if (
      dirs.size === this.watchedDirs.size &&
      [...dirs].every((d) => this.watchedDirs.has(d))
    ) {
      return;
    }
    this.watcher?.close();
    this.watchedDirs = dirs;
    const watcher = this.watcher = Deno.watchFs([...dirs], {
      recursive: false,
    });
    void (async () => {
      try {
        for await (const event of watcher) {
          if (
            event.kind !== "modify" && event.kind !== "create" &&
            event.kind !== "rename"
          ) {
            continue;
          }
          for (const path of event.paths) {
            if (/\.(m?[jt]sx?)$/.test(path) && !this.excluded(path)) {
              this.pending.add(path);
            }
          }
          if (this.pending.size) this.schedule();
        }
      } catch (error) {
        if (watcher === this.watcher) {
          hotLog.warning("watcher error: {error}", { error });
        }
      }
    })();
  }

  private excluded(path: string): boolean {
    const parts = path.split(/[\\/]/);
    return this.exclude.some((segment) => parts.includes(segment));
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      // One pass at a time; changes arriving meanwhile wait for the next.
      this.running ??= this.flush().finally(() => {
        this.running = null;
        if (this.pending.size) this.schedule();
      });
    }, this.debounceMs);
  }

  private async flush(): Promise<void> {
    const changed = [...new Set([...this.held, ...this.pending])];
    this.held.clear();
    this.pending.clear();
    const names = changed.map((f) => f.split(/[\\/]/).pop()).join(", ");
    const actors = this.postal.localActors();
    // Newest first, like shutdown: children before the actors that made them.
    const affected = [...this.graphs.entries()]
      .filter(([id, graph]) =>
        actors.has(id) && changed.some((f) => graph.files.has(f))
      )
      .map(([id]) => id)
      .reverse();
    const mainChanged = changed.filter((f) => this.mainFiles.has(f));
    if (!affected.length && !mainChanged.length) return this.rewatch();
    if (this.check && !(await this.passesCheck(names))) {
      this.held = new Set(changed);
      return this.rewatch();
    }

    // Emit once per file; a file that does not emit does not parse, and nothing changes.
    const relevant = changed.filter((f) =>
      mainChanged.includes(f) ||
      affected.some((id) => this.graphs.get(id)!.files.has(f))
    );
    const emitted = new Map<string, string>();
    this.compilerOptions ??= await denoCompilerOptions();
    for (const file of relevant) {
      try {
        emitted.set(file, await emitModule(file, this.compilerOptions));
      } catch (error) {
        this.log(
          `[hot] ${
            file.split(/[\\/]/).pop()
          } not applied, its code does not load:\n${
            error instanceof Error ? error.message : error
          }`,
        );
        this.held = new Set(changed);
        return this.rewatch();
      }
    }
    const modulesOf = (files: string[]): PatchModule[] =>
      files.filter((f) => emitted.has(f)).map((f) => ({
        url: toFileUrl(f),
        source: emitted.get(f)!,
      }));

    if (mainChanged.length) {
      const result = await applyPatches(modulesOf(mainChanged));
      this.report(names, "main process", result, "restart to apply");
    }
    const replace: [ActorId, PatchResult][] = [];
    for (const id of affected) {
      if (this.stopped) return;
      const files = changed.filter((f) => this.graphs.get(id)!.files.has(f));
      const result = await this.patch(id, modulesOf(files));
      if (applied(result)) {
        this.report(names, id, result);
        continue;
      }
      const hooks = await this.hooks(id);
      if (!hooks?.snapshot && hooks?.replace) {
        replace.push([id, result]);
        continue;
      }
      if (!hooks?.snapshot) {
        this.report(names, id, result, "has no __SNAPSHOT__; restart to apply");
        continue;
      }
      const graph = await this.refresh(id);
      if (graph?.error) {
        this.log(
          `[hot] ${id} not reloaded, its code does not load:\n${graph.error}`,
        );
        continue;
      }
      try {
        const info = await this.postal.reload(id);
        this.log(
          `[hot] ${names}: reloaded ${id} (#${info.reloadCount}; ${
            result.detail ?? result.status
          })`,
        );
      } catch (error) {
        this.log(
          `[hot] ${id} reload failed: ${
            error instanceof Error ? error.message : error
          }`,
        );
      }
    }
    // Last: reloading its owner may have replaced it already.
    for (const [id, result] of replace) {
      if (this.stopped) return;
      if (!this.postal.localActors().has(id)) continue;
      this.postal.PostMessage({ target: id, type: "__HOTREPLACE__", payload: null });
      this.log(`[hot] ${names}: replaced ${id} (${result.detail ?? result.status})`);
    }
    this.rewatch();
  }

  private async patch(
    id: ActorId,
    modules: PatchModule[],
  ): Promise<PatchResult> {
    try {
      const result = await Promise.race([
        this.postal.PostMessage({
          target: id,
          type: "HOTPATCH",
          payload: { modules },
        }, true),
        new Promise((resolve) =>
          setTimeout(
            () => resolve({ status: "error", detail: "no answer to HOTPATCH" }),
            10_000,
          )
        ),
      ]) as PatchResult | null;
      return result?.status
        ? result
        : { status: "error", detail: "no HOTPATCH support" };
    } catch (error) {
      return {
        status: "error",
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private report(
    names: string,
    who: string,
    result: PatchResult,
    otherwise?: string,
  ): void {
    if (result.status === "patched") {
      const fns = result.functions?.length
        ? ` (${result.functions.join(", ")})`
        : "";
      this.log(`[hot] ${names}: patched ${who}${fns}`);
    } else if (result.status === "unchanged" || result.status === "absent") {
      return;
    } else {
      this.log(
        `[hot] ${names}: ${who} ${otherwise ?? "not patched"}: ${
          result.detail ?? result.status
        }`,
      );
    }
  }

  private async passesCheck(names: string): Promise<boolean> {
    const [command, ...args] = this.check!;
    const started = performance.now();
    const output = await new Deno.Command(command, {
      args,
      cwd: Deno.cwd(),
      stdout: "piped",
      stderr: "piped",
    }).output().catch((error) => ({
      success: false,
      stdout: new TextEncoder().encode(String(error)),
      stderr: new Uint8Array(),
    }));
    if (output.success) return true;
    const text = (new TextDecoder().decode(output.stdout) +
      new TextDecoder().decode(output.stderr)).trim().split("\n");
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    this.log(
      `[hot] ${names}: not reloaded, \`${
        this.check!.join(" ")
      }\` failed (${seconds}s):\n` +
        text.slice(-30).join("\n"),
    );
    return false;
  }

  private async hooks(
    id: ActorId,
  ): Promise<{ snapshot?: boolean; replace?: boolean } | null> {
    try {
      return await Promise.race([
        this.postal.PostMessage(
          { target: id, type: "HOTINFO", payload: null },
          true,
        ),
        new Promise((resolve) => setTimeout(() => resolve(null), 2_000)),
      ]) as { snapshot?: boolean; replace?: boolean } | null;
    } catch {
      // A worker built before HOTINFO existed does not know the message.
      return null;
    }
  }
}

/** Local files in `url`'s module graph, and the first module error if any does not load. */
async function moduleGraph(url: string): Promise<Graph> {
  const output = await new Deno.Command(Deno.execPath(), {
    args: ["info", "--json", url],
    cwd: Deno.cwd(),
    stdout: "piped",
    stderr: "null",
  }).output();
  const files = new Set<string>();
  let error: string | null = null;
  try {
    const info = JSON.parse(new TextDecoder().decode(output.stdout)) as {
      modules: { specifier: string; error?: string }[];
    };
    for (const module of info.modules) {
      if (module.error) error ??= module.error;
      if (module.specifier.startsWith("file:")) {
        files.add(fromFileUrl(module.specifier));
      }
    }
  } catch (cause) {
    error = `deno info failed for ${url}: ${cause}`;
  }
  return { files, error };
}

function applied(result: PatchResult): boolean {
  return result.status === "patched" || result.status === "unchanged" ||
    result.status === "absent";
}

function toFileUrl(path: string): string {
  const normalized = path.replaceAll("\\", "/");
  return new URL(
    `file://${normalized.startsWith("/") ? "" : "/"}${
      normalized.split("/").map(encodeURIComponent).join("/")
    }`,
  ).href;
}

function fromFileUrl(url: string): string {
  const path = decodeURIComponent(new URL(url).pathname);
  return Deno.build.os === "windows"
    ? path.slice(1).replaceAll("/", "\\")
    : path;
}

function dirname(path: string): string {
  const index = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return index > 0 ? path.slice(0, index) : path;
}
