/**
 * Cross-platform StageForge native subprocess proxy (Windows, Linux, macOS).
 *
 * Speaks the same `protocol: 1` newline-delimited JSON framing as `NativeUnixProxy`
 * (`{"kind":"ready",...}`, `{"kind":"message","data":...}`), over the child's `stdin`/`stdout`
 * pipes (`stderr` is inherited for logs).
 */
import type { PostalService } from "./PostalService.ts";
import { type ActorId, createActorId } from "./types.ts";
import {
  decodeWebSocketWorkerMessage,
  encodeWebSocketWorkerMessage,
} from "./webSocketWorkerCodec.ts";

export type NativeSubprocessOptions = {
  cmd: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** Handshake timeout in ms (default 5000). */
  timeoutMs?: number;
};

type Addressed = {
  address: { fm: string; to: string };
  type: string;
  payload?: unknown;
};

const ACTOR_ID_RE =
  /^[^@]+@[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function combine(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export class NativeStdioProxy extends EventTarget implements Worker {
  onmessage: ((this: Worker, ev: MessageEvent) => unknown) | null = null;
  onmessageerror: ((this: Worker, ev: MessageEvent) => unknown) | null = null;
  onerror: ((this: Worker, ev: ErrorEvent) => unknown) | null = null;

  private readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();
  private writes = Promise.resolve();
  private ended = false;
  private readonly pending = new Map<string, Addressed>();

  private constructor(
    readonly actorId: ActorId,
    private readonly child: Deno.ChildProcess,
    private readonly reader: ReadableStreamDefaultReader<Uint8Array>,
    private buffered: Uint8Array,
  ) {
    super();
    this.writer = child.stdin.getWriter();
    void this.readLoop().catch((err) => this.end(String(err), true));
  }

  get exited(): Promise<Deno.CommandStatus> {
    return this.child.status;
  }

  static async spawn(options: NativeSubprocessOptions): Promise<NativeStdioProxy> {
    const child = new Deno.Command(options.cmd, {
      args: options.args ?? [],
      cwd: options.cwd,
      env: options.env,
      stdin: "piped",
      stdout: "piped",
      stderr: "inherit",
    }).spawn();

    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();
    const timeoutMs = options.timeoutMs ?? 5000;
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      const hello = (async () => {
        let buffered: Uint8Array = new Uint8Array(0);
        for (;;) {
          const { value, done } = await reader.read();
          if (done) {
            throw new Error(`Native actor ${options.cmd} closed before announcing identity`);
          }
          buffered = combine(buffered, value);
          const nl = buffered.indexOf(10);
          if (nl >= 0) {
            if (nl > 16384) throw new Error("Native actor ready announcement too large");
            const line = decoder.decode(buffered.subarray(0, nl)).replace(/\r$/, "");
            const packet = decodeWebSocketWorkerMessage(line) as {
              kind?: string;
              actorId?: string;
              protocol?: number;
            };
            if (
              packet.kind !== "ready" || packet.protocol !== 1 ||
              typeof packet.actorId !== "string" || !ACTOR_ID_RE.test(packet.actorId)
            ) {
              throw new Error(`Invalid native actor handshake: ${line.slice(0, 200)}`);
            }
            return new NativeStdioProxy(
              createActorId(packet.actorId),
              child,
              reader,
              buffered.slice(nl + 1),
            );
          }
          if (buffered.length > 16384) {
            throw new Error("Native actor ready announcement exceeded 16 KiB without newline");
          }
        }
      })();

      return await Promise.race([
        hello,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Native actor ${options.cmd} handshake timed out`)),
            timeoutMs,
          );
        }),
      ]);
    } catch (error) {
      try {
        reader.releaseLock();
      } catch { /* ignore */ }
      try {
        child.kill("SIGKILL");
      } catch { /* exited */ }
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  postMessage(raw: unknown): void {
    if (this.ended) return;
    const msg = raw as Addressed;
    if (!msg?.address || typeof msg.type !== "string") return;
    const colon = msg.type.indexOf(":");
    if (colon >= 0) {
      this.pending.set(msg.type.slice(colon + 1), msg);
    }
    const line = encodeWebSocketWorkerMessage({ kind: "message", data: msg }) + "\n";
    const bytes = this.encoder.encode(line);
    this.writes = this.writes.then(() => this.writer.write(bytes)).catch((err) => {
      this.end(String(err), true);
    });
  }

  terminate(): void {
    this.end("terminated", false);
    try {
      this.child.kill("SIGTERM");
    } catch { /* exited */ }
  }

  private async readLoop(): Promise<void> {
    for (;;) {
      let nl: number;
      while ((nl = this.buffered.indexOf(10)) >= 0) {
        const line = this.decoder.decode(this.buffered.subarray(0, nl)).replace(/\r$/, "");
        this.buffered = this.buffered.slice(nl + 1);
        if (!line) continue;
        let packet: { kind?: string; data?: Addressed };
        try {
          packet = decodeWebSocketWorkerMessage(line) as { kind?: string; data?: Addressed };
        } catch {
          continue;
        }
        if (packet?.kind !== "message" || !packet.data) continue;
        const msg = packet.data;
        const colon = msg.type?.indexOf(":") ?? -1;
        if (colon >= 0) {
          this.pending.delete(msg.type.slice(colon + 1));
        }
        this.onmessage?.(new MessageEvent("message", { data: msg }));
      }
      const { value, done } = await this.reader.read();
      if (done) {
        this.end("subprocess stdout closed", false);
        return;
      }
      this.buffered = combine(this.buffered, value);
    }
  }

  private end(reason: string, isError: boolean): void {
    if (this.ended) return;
    this.ended = true;
    for (const [cb, req] of this.pending) {
      const base = req.type.slice(0, req.type.indexOf(":"));
      this.onmessage?.(
        new MessageEvent("message", {
          data: {
            address: { fm: this.actorId, to: req.address.fm },
            type: `${base}:${cb}`,
            payload: { __actorError: { message: reason, type: base, event: "proxy-closed" } },
          },
        }),
      );
    }
    this.pending.clear();
    try {
      void this.writer.close().catch(() => {});
    } catch { /* ignore */ }
    if (isError) {
      this.onerror?.(new ErrorEvent("error", { message: reason }));
    }
  }
}

/**
 * Spawn a cross-platform native subprocess speaking StageForge `protocol: 1` NDJSON over stdio
 * and attach it to `postal` as a first-class StageForge actor.
 */
export async function attachNativeSubprocess(
  postal: PostalService,
  options: NativeSubprocessOptions,
): Promise<{ actorId: ActorId; proxy: NativeStdioProxy; exited: Promise<Deno.CommandStatus> }> {
  const proxy = await NativeStdioProxy.spawn(options);
  try {
    postal.attachProxy(proxy.actorId, proxy, {
      transport: "native-stdio",
      endpoint: { cmd: options.cmd },
    });
    return { actorId: proxy.actorId, proxy, exited: proxy.exited };
  } catch (error) {
    proxy.terminate();
    throw error;
  }
}
