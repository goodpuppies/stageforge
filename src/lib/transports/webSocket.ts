/**
 * `websocket`: a WebSocket between actors on different processes, hosts, or in a browser.
 *
 * Only a Deno actor can listen. It serves one lazily started server per worker; each listen
 * issues a single-use token, which the connecting side must send as its first frame. The
 * descriptor `{url, token}` travels only over the existing actor route, so the socket inherits
 * that route's peer identity instead of trusting whoever reaches the URL.
 *
 * Binary data (an ArrayBuffer or typed array as the whole message) goes as a binary frame and
 * arrives as an ArrayBuffer. Everything else goes as JSON text (BigInts preserved), so values
 * JSON cannot represent (Maps, Dates, typed arrays nested in objects) do not survive.
 */
import {
  FrameSink,
  type ListenResult,
  type Reach,
  type TransportFrame,
  type TransportKind,
  type TransportLink,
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

class SocketLink extends FrameSink implements TransportLink {
  onclose: ((reason?: string) => void) | null = null;
  #closing = false;
  constructor(private readonly socket: WebSocket) {
    super();
    socket.binaryType = "arraybuffer";
    socket.onmessage = (event) => {
      if (event.data instanceof ArrayBuffer) {
        this.deliver({ t: "d", d: event.data });
        return;
      }
      try {
        this.deliver(
          decodeWebSocketWorkerMessage(String(event.data)) as TransportFrame,
        );
      } catch {
        // Drop malformed frames; the peer speaks this protocol or nothing.
      }
    };
    socket.onclose = (event) => {
      if (!this.#closing) {
        this.onclose?.(event.reason || `socket closed (${event.code})`);
      }
    };
    socket.onerror = () => {};
  }
  send(frame: TransportFrame): void {
    if (frame.t === "d" && frame.d instanceof ArrayBuffer) {
      this.socket.send(frame.d);
    } else if (frame.t === "d" && ArrayBuffer.isView(frame.d)) {
      const view = frame.d;
      this.socket.send(
        new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice(),
      );
    } else {
      this.socket.send(encodeWebSocketWorkerMessage(frame));
    }
  }
  close(): void {
    this.#closing = true;
    try {
      this.socket.close(1000);
    } catch {
      // Already closed.
    }
  }
}

type Waiting = {
  resolve: (link: TransportLink) => void;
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
            const link = new SocketLink(socket);
            socket.send(JSON.stringify({ ok: true }));
            entry.resolve(link);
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
    async listen(): Promise<ListenResult> {
      const address = await ensureServer();
      const token = crypto.randomUUID() + crypto.randomUUID();
      let entry!: Waiting;
      const link = new Promise<TransportLink>((resolve, reject) => {
        entry = { resolve, reject };
      });
      waiting.set(token, entry);
      // A cancelled listen rejects nobody is awaiting; keep that from surfacing as unhandled.
      link.catch(() => {});
      return {
        descriptor: { url: address, token },
        link,
        cancel: () => {
          if (waiting.delete(token)) {
            entry.reject(new Error("listen cancelled"));
          }
        },
      };
    },
    connect(descriptor: unknown): Promise<TransportLink> {
      const { url: target, token } = (descriptor ?? {}) as {
        url?: unknown;
        token?: unknown;
      };
      if (typeof target !== "string" || typeof token !== "string") {
        return Promise.reject(
          new Error("websocket descriptor needs url and token"),
        );
      }
      return new Promise((resolve, reject) => {
        const socket = new WebSocket(target);
        socket.onopen = () => socket.send(JSON.stringify({ token }));
        socket.onerror = () =>
          reject(new Error(`websocket transport could not reach ${target}`));
        socket.onclose = (event) =>
          reject(
            new Error(
              `websocket transport refused: ${event.reason || event.code}`,
            ),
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
          resolve(new SocketLink(socket));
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
