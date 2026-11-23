/**
 * `webtransport`: a WebTransport session between actors, usable from a browser on an https page
 * without a CA-signed certificate. The listener's self-signed certificate is pinned by its hash,
 * which travels over `ctx.signal` (the existing actor route).
 *
 * Only Deno can listen (`Deno.QuicEndpoint`, needs `--unstable-net`); it needs a certificate the
 * browser accepts for pinning: ECDSA P-256, valid for at most 14 days. Each listen issues a
 * single-use token, carried in the URL path. Anything with `WebTransport` can connect.
 *
 * The connection is the `WebTransport` session (datagrams, streams). The message layer
 * (`messages(transport)`) uses the session's first bidirectional stream, opened by the
 * connecting side: frames are a 4-byte big-endian length, a 1-byte tag (0 JSON text, 1 binary),
 * then the payload. Binary data as the whole message arrives as an ArrayBuffer, as on the
 * WebSocket kind.
 *
 * Not registered by default: `registerTransportKind(webTransportTransport({ certificate, hostname }))`
 * to listen, `registerTransportKind(webTransportTransport())` to connect only.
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

/** The listener's certificate and key, PEM. Its hash (SHA-256 of the DER) is what peers pin. */
export type WebTransportCertificate = { cert: string; key: string };

/** SHA-256 of a PEM certificate's DER: the value for `serverCertificateHashes`. */
export async function certificateHash(pem: string): Promise<Uint8Array> {
  const body = pem.match(
    /-----BEGIN CERTIFICATE-----([^-]+)-----END CERTIFICATE-----/,
  )?.[1];
  if (!body) throw new Error("no PEM certificate");
  const der = fromBase64(body.replace(/\s/g, ""));
  return new Uint8Array(await crypto.subtle.digest("SHA-256", der));
}

export type WebTransportTransportOptions = {
  /** Listener certificate; without it this side only connects. */
  certificate?: WebTransportCertificate;
  /** Bind address. Default 127.0.0.1. */
  hostname?: string;
  /** Default 0: any free port. */
  port?: number;
  /** Host peers connect to, when it differs from the bind address. */
  publicHost?: string;
  /** Reach to advertise. Default: "host" for loopback binds, "network" otherwise. */
  reach?: Reach;
};

const PATH = "/stageforge/transport/";
const MAX_FRAME = 64 * 1024 * 1024;

type Session = WebTransport;

function toBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}
function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

class StreamFrames extends FrameSink implements FrameLink {
  #writer: Promise<WritableStreamDefaultWriter<Uint8Array>>;
  #sending: Promise<void> = Promise.resolve();
  #encoder = new TextEncoder();
  #decoder = new TextDecoder();

  constructor(stream: Promise<WebTransportBidirectionalStream>) {
    super();
    this.#writer = stream.then((s) => s.writable.getWriter());
    this.#writer.catch(() => {});
    void stream.then((s) =>
      this.#read(
        s.readable.getReader() as ReadableStreamDefaultReader<Uint8Array>,
      )
    )
      .catch(() => {});
  }

  send(frame: TransportFrame): void {
    let tag = 0;
    let payload: Uint8Array;
    if (frame.t === "d" && frame.d instanceof ArrayBuffer) {
      tag = 1;
      payload = new Uint8Array(frame.d);
    } else if (frame.t === "d" && ArrayBuffer.isView(frame.d)) {
      tag = 1;
      const view = frame.d;
      payload = new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
        .slice();
    } else {
      payload = this.#encoder.encode(encodeWebSocketWorkerMessage(frame));
    }
    const out = new Uint8Array(5 + payload.byteLength);
    new DataView(out.buffer).setUint32(0, payload.byteLength);
    out[4] = tag;
    out.set(payload, 5);
    this.#sending = this.#sending.then(async () => {
      await (await this.#writer).write(out);
    }).catch(() => {});
  }

  async #read(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
    let buffer = new Uint8Array(0);
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      const joined = new Uint8Array(buffer.byteLength + value.byteLength);
      joined.set(buffer);
      joined.set(value, buffer.byteLength);
      buffer = joined;
      while (buffer.byteLength >= 5) {
        const length = new DataView(buffer.buffer, buffer.byteOffset).getUint32(
          0,
        );
        if (length > MAX_FRAME) {
          await reader.cancel("frame too large");
          return;
        }
        if (buffer.byteLength < 5 + length) break;
        const tag = buffer[4];
        const payload = buffer.slice(5, 5 + length);
        buffer = buffer.slice(5 + length);
        if (tag === 1) {
          this.deliver({ t: "d", d: payload.buffer });
          continue;
        }
        try {
          this.deliver(
            decodeWebSocketWorkerMessage(
              this.#decoder.decode(payload),
            ) as TransportFrame,
          );
        } catch {
          // Drop malformed frames; the peer speaks this protocol or nothing.
        }
      }
    }
  }
}

function sessionConnection(
  session: Session,
  connector: boolean,
): KindConnection<Session> {
  const { closed, end } = closedSignal();
  session.closed.then(
    (info) => end(info?.reason || "session closed"),
    (error) =>
      end(`session failed: ${error instanceof Error ? error.message : error}`),
  );
  let frames: StreamFrames | null = null;
  return {
    connection: session,
    closed,
    close(reason) {
      try {
        session.close({ closeCode: 0, reason: reason?.slice(0, 1024) ?? "" });
      } catch {
        // Already closed.
      }
      end(reason);
    },
    frames() {
      if (frames) return frames;
      const stream = connector
        ? session.createBidirectionalStream()
        : session.incomingBidirectionalStreams.getReader().read().then(
          ({ value }) => {
            if (!value) {
              throw new Error("session ended before the message stream opened");
            }
            return value;
          },
        );
      return frames = new StreamFrames(stream);
    },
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

type QuicDeno = {
  QuicEndpoint: new (options: { hostname?: string; port?: number }) => {
    addr: { port: number };
    listen(
      options: { cert: string; key: string; alpnProtocols: string[] },
    ):
      & AsyncIterable<{
        accept(): Promise<unknown>;
      }>
      & { stop(): void };
    close(): void;
  };
  upgradeWebTransport(conn: unknown): Promise<Session & { url: string }>;
};

export function webTransportTransport(
  options: WebTransportTransportOptions = {},
): TransportKind & { shutdown(): Promise<void> } {
  const hostname = options.hostname ?? "127.0.0.1";
  const quic = (globalThis as { Deno?: Partial<QuicDeno> }).Deno;
  const canListen = !!options.certificate &&
    typeof quic?.QuicEndpoint === "function" &&
    typeof quic.upgradeWebTransport === "function";
  const waiting = new Map<string, Waiting>();
  let endpoint: InstanceType<QuicDeno["QuicEndpoint"]> | null = null;
  let base: string | null = null;
  let hash: Promise<string> | null = null;

  async function serve(
    listener: AsyncIterable<{ accept(): Promise<unknown> }>,
  ): Promise<void> {
    for await (const incoming of listener) {
      void (async () => {
        const session = await quic!.upgradeWebTransport!(
          await incoming.accept(),
        );
        const token = new URL(session.url).pathname.slice(PATH.length);
        const entry = waiting.get(token);
        if (!entry) {
          session.close({ closeCode: 4401, reason: "unknown or used token" });
          return;
        }
        waiting.delete(token);
        await session.ready;
        entry.resolve(sessionConnection(session, false));
      })().catch(() => {});
    }
  }

  function ensureServer(): string {
    if (base) return base;
    const certificate = options.certificate!;
    endpoint = new quic!.QuicEndpoint!({ hostname, port: options.port ?? 0 });
    const listener = endpoint.listen({
      cert: certificate.cert,
      key: certificate.key,
      alpnProtocols: ["h3"],
    });
    void serve(listener).catch(() => {});
    const host = options.publicHost ?? hostname;
    base = `https://${
      host.includes(":") ? `[${host}]` : host
    }:${endpoint.addr.port}${PATH}`;
    return base;
  }

  return {
    kind: "webtransport",
    preferListener: "responder",
    listenReach: () =>
      canListen
        ? (options.reach ?? (isLoopback(hostname) ? "host" : "network"))
        : null,
    connectReach: () => typeof WebTransport === "undefined" ? null : "network",
    async establish(ctx: EstablishContext): Promise<KindConnection> {
      if (ctx.side === "listener") {
        if (!canListen) throw new Error("webtransport cannot listen here");
        hash ??= certificateHash(options.certificate!.cert).then(toBase64);
        const pinned = await hash;
        const url = ensureServer();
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
          ctx.signal.send({ url: url + token, hash: pinned });
          return await connection;
        } finally {
          ctx.signal.abort.removeEventListener("abort", onAbort);
        }
      }

      const descriptor = await ctx.signal.recv();
      const { url, hash: pinned } = (descriptor ?? {}) as {
        url?: unknown;
        hash?: unknown;
      };
      if (typeof url !== "string" || typeof pinned !== "string") {
        throw new Error("webtransport descriptor needs url and hash");
      }
      const session = new WebTransport(url, {
        serverCertificateHashes: [{
          algorithm: "sha-256",
          value: fromBase64(pinned),
        }],
      });
      try {
        await session.ready;
      } catch (error) {
        throw new Error(`webtransport could not reach ${url}: ${error}`);
      }
      return sessionConnection(session, true);
    },
    shutdown() {
      for (const entry of waiting.values()) {
        entry.reject(new Error("transport shut down"));
      }
      waiting.clear();
      endpoint?.close();
      endpoint = null;
      base = null;
      return Promise.resolve();
    },
  };
}
