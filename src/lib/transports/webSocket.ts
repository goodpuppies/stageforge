/**
 * `websocket`: a WebSocket between actors on different processes, hosts, or in a browser.
 *
 * Only a Deno actor can listen. It serves one lazily started server per worker; each listen
 * issues a single-use token, which the connecting side must send as its first frame. The
 * descriptor `{url, token}` travels only over `ctx.signal` (the existing actor route), so the
 * socket inherits that route's peer identity instead of trusting whoever reaches the URL.
 *
 * The connection is the `WebSocket`, open and past the handshake, with `binaryType`
 * "arraybuffer". Messages that arrive before `onmessage` is set are kept and replayed to it. Use it
 * directly, or run the message layer over it (`messages(transport)`): binary data (an ArrayBuffer
 * or typed array as the whole message) then goes as a binary frame and arrives as an ArrayBuffer;
 * everything else goes as JSON text (BigInts and bytes kept).
 *
 * Not registered by default: an actor that should listen or connect this way registers it,
 * `registerTransportKind(webSocketTransport({ hostname, publicUrl }))`.
 */
import {
  closedSignal,
  type EstablishContext,
  type FrameLink,
  FrameSink,
  type KindConnection,
  type Reach,
  type TransportFrame,
  type TransportKind,
} from "./shared.ts";
import {
  decodeWebSocketWorkerMessage,
  encodeWebSocketWorkerMessage,
} from "../webSocketWorkerCodec.ts";

export type WebSocketTransportOptions = {
  /** Bind address. Default 127.0.0.1 (same host only). */
  hostname?: string;
  /** Default 0: any free port. */
  port?: number;
  /** URL peers connect to, when it differs from the bind address (a proxy, a tailnet name). */
  publicUrl?: string;
  /** Reach to advertise. Default: "host" for loopback binds, "network" otherwise. */
  reach?: Reach;
};

const PATH = "/stageforge/transport";

class SocketFrames extends FrameSink implements FrameLink {
  constructor(private readonly socket: WebSocket) {
    super();
    socket.onmessage = (event) => {
      if (event.data instanceof ArrayBuffer) {
        this.deliver({ t: "d", d: event.data });
        return;
      }
      try {
        this.deliver(decodeWebSocketWorkerMessage(String(event.data)) as TransportFrame);
      } catch {
        // Drop malformed frames; the peer speaks this protocol or nothing.
      }
    };
  }
  send(frame: TransportFrame): void {
    if (frame.t === "d" && frame.d instanceof ArrayBuffer) {
      this.socket.send(frame.d);
    } else if (frame.t === "d" && ArrayBuffer.isView(frame.d)) {
      const view = frame.d;
      this.socket.send(new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice());
    } else {
      this.socket.send(encodeWebSocketWorkerMessage(frame));
    }
  }
}

/**
 * Messages can arrive before anyone listens: the peer may send the moment the socket opens. Keep
 * them, and replay them to the first `onmessage` handler set on this socket.
 */
function keepEarlyMessages(socket: WebSocket): void {
  socket.onmessage = null;
  const early: MessageEvent[] = [];
  const keep = (event: MessageEvent) => early.push(event);
  socket.addEventListener("message", keep);
  let handler: ((this: WebSocket, event: MessageEvent) => unknown) | null = null;
  socket.addEventListener("message", (event) => handler?.call(socket, event));
  Object.defineProperty(socket, "onmessage", {
    configurable: true,
    get: () => handler,
    set(next: typeof handler) {
      handler = next;
      if (!next) return;
      socket.removeEventListener("message", keep);
      for (const event of early.splice(0)) next.call(socket, event);
    },
  });
}

function socketConnection(socket: WebSocket): KindConnection<WebSocket> {
  const { closed, end } = closedSignal();
  let frames: SocketFrames | null = null;
  socket.binaryType = "arraybuffer";
  keepEarlyMessages(socket);
  socket.onerror = () => {};
  socket.addEventListener("close", (event) => end(event.reason || `socket closed (${event.code})`));
  return {
    connection: socket,
    closed,
    close(reason) {
      try {
        // A close reason is at most 123 bytes.
        socket.close(1000, reason?.slice(0, 120));
      } catch {
        // Already closed.
      }
      end(reason);
    },
    frames: () => frames ??= new SocketFrames(socket),
  };
}

type Waiting = {
  resolve: (connection: KindConnection) => void;
  reject: (error: Error) => void;
};

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "::1" ||
    hostname.startsWith("127.");
}

export function webSocketTransport(
  options: WebSocketTransportOptions = {},
): TransportKind & {
  /** Stop the listening server, if one was started. Pending listens fail. */
  shutdown(): Promise<void>;
} {
  const hostname = options.hostname ?? "127.0.0.1";
  const canServe =
    typeof (globalThis as { Deno?: { serve?: unknown } }).Deno?.serve ===
      "function";
  const waiting = new Map<string, Waiting>();
  let server: Deno.HttpServer | null = null;
  let url: string | null = null;

  function ensureServer(): Promise<string> {
    if (url) return Promise.resolve(url);
    return new Promise((resolve, reject) => {
      try {
        server = Deno.serve({
          hostname,
          port: options.port ?? 0,
          onListen: (address) => {
            const port = (address as Deno.NetAddr).port;
            const host = hostname.includes(":") ? `[${hostname}]` : hostname;
            url = options.publicUrl ?? `ws://${host}:${port}${PATH}`;
            resolve(url);
          },
        }, (request) => {
          if (new URL(request.url).pathname !== PATH) {
            return new Response("Not found", { status: 404 });
          }
          if (request.headers.get("upgrade") !== "websocket") {
            return new Response("WebSocket only", { status: 426 });
          }
          const { socket, response } = Deno.upgradeWebSocket(request);
          socket.onmessage = (event) => {
            let token: unknown;
            try {
              token =
                (JSON.parse(String(event.data)) as { token?: unknown }).token;
            } catch {
              token = undefined;
            }
            const entry = typeof token === "string"
              ? waiting.get(token)
              : undefined;
            if (!entry) {
              socket.close(4401, "unknown or used token");
              return;
            }
            waiting.delete(token as string);
            socket.onmessage = null;
            socket.send(JSON.stringify({ ok: true }));
            entry.resolve(socketConnection(socket));
          };
          return response;
        });
      } catch (error) {
        reject(error);
      }
    });
  }

  return {
    kind: "websocket",
    preferListener: "responder",
    listenReach: () =>
      canServe
        ? (options.reach ?? (isLoopback(hostname) ? "host" : "network"))
        : null,
    connectReach: () => typeof WebSocket === "undefined" ? null : "network",
    async establish(ctx: EstablishContext): Promise<KindConnection> {
      if (ctx.side === "listener") {
        const address = await ensureServer();
        const token = crypto.randomUUID() + crypto.randomUUID();
        let entry!: Waiting;
        const connection = new Promise<KindConnection>((resolve, reject) => {
          entry = { resolve, reject };
        });
        waiting.set(token, entry);
        const onAbort = () => {
          if (waiting.delete(token)) {
            entry.reject(new Error("listen cancelled"));
          }
        };
        if (ctx.signal.abort.aborted) {
          onAbort();
          return await connection;
        }
        ctx.signal.abort.addEventListener("abort", onAbort, { once: true });
        try {
          ctx.signal.send({ url: address, token });
          return await connection;
        } finally {
          ctx.signal.abort.removeEventListener("abort", onAbort);
        }
      }

      const descriptor = await ctx.signal.recv();
      const { url: target, token } = (descriptor ?? {}) as {
        url?: unknown;
        token?: unknown;
      };
      if (typeof target !== "string" || typeof token !== "string") {
        throw new Error("websocket descriptor needs url and token");
      }
      return await new Promise<KindConnection>((resolve, reject) => {
        const socket = new WebSocket(target);
        const onAbort = () => {
          try {
            socket.close();
          } catch {
            // ignore
          }
          reject(new Error("connect cancelled"));
        };
        if (ctx.signal.abort.aborted) return onAbort();
        ctx.signal.abort.addEventListener("abort", onAbort, { once: true });
        const finish = (fn: () => void) => {
          ctx.signal.abort.removeEventListener("abort", onAbort);
          fn();
        };
        socket.onopen = () => socket.send(JSON.stringify({ token }));
        socket.onerror = () =>
          finish(() => reject(new Error(`websocket transport could not reach ${target}`)));
        socket.onclose = (event) =>
          finish(() =>
            reject(
              new Error(
                `websocket transport refused: ${event.reason || event.code}`,
              ),
            )
          );
        socket.onmessage = (event) => {
          try {
            if (
              (JSON.parse(String(event.data)) as { ok?: unknown }).ok !== true
            ) throw 0;
          } catch {
            socket.close(4400, "bad handshake");
            return;
          }
          socket.onclose = null;
          finish(() => resolve(socketConnection(socket)));
        };
      });
    },
    async shutdown() {
      for (const entry of waiting.values()) {
        entry.reject(new Error("transport shut down"));
      }
      waiting.clear();
      const running = server;
      server = null;
      url = null;
      await running?.shutdown();
    },
  };
}
