/**
 * Hot reload for local actors, driven by each actor's module graph (Deno only).
 *
 * `postal.enableHotReload()` resolves every local actor's import graph with
 * `deno info --json`, watches the directories of those files, and when a file
 * changes reloads the actors whose graph contains it (`PostalService.reload`:
 * snapshot, shutdown, recreate with the same id, restore).
 *
 * An actor opts in by defining `__SNAPSHOT__` (returning `null` is fine for a
 * stateless actor). Reloading one without it would bring it back unconfigured,
 * so those, and changes to the main process's own modules, are only reported.
 *
 * A change that no longer parses leaves the running actor alone: the graph is
 * re-read before reloading and a module error skips the reload. With `check`
 * (for example the project's type check), nothing reloads unless it passes.
 */
import { LogChannel } from "@mommysgoodpuppy/logchannel";
import type { ActorId } from "./types.ts";
import type { PostalService } from "./PostalService.ts";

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
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;
  private readonly exclude: string[];
  private readonly debounceMs: number;
  private readonly log: (line: string) => void;
  private readonly check: string[] | null;

  constructor(
    private readonly postal: PostalService,
    options: HotReloadOptions = {},
  ) {
    this.exclude = options.excludeSegments ?? DEFAULT_EXCLUDE;
    this.debounceMs = options.debounceMs ?? 150;
    this.log = options.log ?? ((line) => console.log(line));
    this.check = options.check?.length ? options.check : null;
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
          LogChannel.log("postalservice", `[hot] watcher: ${error}`);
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
    const changed = [...this.pending];
    this.pending.clear();
    const names = changed.map((f) => f.split(/[\\/]/).pop()).join(", ");

    if (changed.some((f) => this.mainFiles.has(f))) {
      this.log(`[hot] ${names}: main-process code changed; restart to apply`);
    }
    const actors = this.postal.localActors();
    // Newest first, like shutdown: children before the actors that made them.
    const affected = [...this.graphs.entries()]
      .filter(([id, graph]) =>
        actors.has(id) && changed.some((f) => graph.files.has(f))
      )
      .map(([id]) => id)
      .reverse();
    const reloadable: ActorId[] = [];
    for (const id of affected) {
      if (await this.reloadable(id)) reloadable.push(id);
      else {this.log(
          `[hot] ${names}: ${id} has no __SNAPSHOT__; restart to apply`,
        );}
    }
    if (reloadable.length && this.check && !(await this.passesCheck(names))) {
      this.rewatch();
      return;
    }
    for (const id of reloadable) {
      if (this.stopped) return;
      const graph = await this.refresh(id);
      if (graph?.error) {
        this.log(
          `[hot] ${id} not reloaded, its code does not load:\n${graph.error}`,
        );
        continue;
      }
      try {
        const info = await this.postal.reload(id);
        this.log(`[hot] ${names}: reloaded ${id} (#${info.reloadCount})`);
      } catch (error) {
        this.log(
          `[hot] ${id} reload failed: ${
            error instanceof Error ? error.message : error
          }`,
        );
      }
    }
    this.rewatch();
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

  private async reloadable(id: ActorId): Promise<boolean> {
    try {
      const info = await Promise.race([
        this.postal.PostMessage(
          { target: id, type: "HOTINFO", payload: null },
          true,
        ),
        new Promise((resolve) => setTimeout(() => resolve(null), 2_000)),
      ]) as { snapshot?: boolean } | null;
      return info?.snapshot === true;
    } catch {
      // A worker built before HOTINFO existed does not know the message.
      return false;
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
