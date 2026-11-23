import {
  actorState,
  closedSignal,
  type EstablishContext,
  messages,
  PostMan,
  registerTransportKind,
  Transport,
  webSocketTransport,
  type WebTransportCertificate,
  webTransportTransport,
} from "../../src/mod.ts";

const state = actorState({ name: "transport-peer" });
const held = new Map<string, Transport>();
const closes: Array<{ id: string; reason?: string }> = [];
const seqs: number[] = [];

function remember(transport: Transport) {
  held.set(transport.id, transport);
  messages(transport).onclose = (reason) =>
    closes.push({ id: transport.id, reason });
}

new PostMan(
  state,
  {
    __INIT__: () => {
      registerTransportKind(webSocketTransport());
      registerTransportKind({
        kind: "multisig",
        preferListener: "responder",
        listenReach: () => "network",
        connectReach: () => "network",
        async establish(ctx: EstablishContext) {
          const { closed, end } = closedSignal();
          const handshake: string[] = [];
          const trickle: string[] = [];
          if (ctx.role === "initiator") {
            ctx.signal.send("offer");
            handshake.push("offer");
            handshake.push(String(await ctx.signal.recv()));
            ctx.signal.send("ack");
            handshake.push("ack");
          } else {
            handshake.push(String(await ctx.signal.recv()));
            ctx.signal.send("answer");
            handshake.push("answer");
            handshake.push(String(await ctx.signal.recv()));
          }
          ctx.signal.onmessage = (data) => trickle.push(String(data));
          return {
            connection: { handshake, trickle, signal: ctx.signal },
            closed,
            close: (reason) => end(reason),
          };
        },
      });
      Transport.accept("multisig-test", (transport) => {
        const conn = transport.connection as {
          signal: { send(v: unknown): void };
        };
        conn.signal.send("cand-1");
        conn.signal.send("cand-2");
      });
      // Echo every message back on the transport it came from.
      // Speaks first, the moment the socket opens.
      Transport.accept("raw-hello", (transport) => {
        (transport.connection as WebSocket).send("hello first");
      });
      // The raw connection, no message layer: echo what arrives, uppercased.
      Transport.accept("raw-echo", (transport) => {
        const socket = transport.connection as WebSocket;
        socket.onmessage = (event) =>
          socket.send(String(event.data).toUpperCase());
      });
      Transport.accept("echo", (transport) => {
        remember(transport);
        const m = messages(transport);
        m.onmessage = (data) => m.send(data);
      });
    },
    /** Open an echo transport to `peer`, send each message and collect the echoes. */
    ROUNDTRIP: async (
      payload: {
        peer: string;
        kinds?: string[];
        messages: unknown[];
        keep?: boolean;
      },
    ) => {
      const transport = await Transport.open(payload.peer, {
        purpose: "echo",
        kinds: payload.kinds,
      });
      remember(transport);
      const m = messages(transport);
      const echoes: unknown[] = [];
      const done = new Promise<void>((resolve) => {
        m.onmessage = (data) => {
          echoes.push(
            data instanceof Uint8Array || data instanceof ArrayBuffer
              ? { bytes: [...new Uint8Array(data as ArrayBuffer)] }
              : data,
          );
          if (echoes.length === payload.messages.length) resolve();
        };
      });
      for (const message of payload.messages) {
        if (message && typeof message === "object" && "bytes" in message) {
          const bytes = new Uint8Array((message as { bytes: number[] }).bytes);
          m.send(bytes, [bytes.buffer]);
        } else m.send(message);
      }
      await done;
      if (!payload.keep) m.close("done");
      return { kind: transport.info.kind, id: transport.id, echoes };
    },
    OPENBAD: async (payload: { peer: string }) => {
      try {
        await Transport.open(payload.peer, { purpose: "nobody-accepts-this" });
        return "opened";
      } catch (error) {
        return String(error);
      }
    },
    CLOSE: (payload: { id: string; reason: string }) => {
      const transport = held.get(payload.id);
      if (transport) messages(transport).close(payload.reason);
      return true;
    },
    CLOSES: (_payload: null) => closes,
    /** Accept (with a certificate) or connect (without) over webtransport too. */
    USEWEBTRANSPORT: (payload: { certificate?: WebTransportCertificate }) => {
      registerTransportKind(
        webTransportTransport({ certificate: payload.certificate }),
      );
      return true;
    },
    /** Record a sequence number; SEQS returns what arrived, in arrival order. */
    SEQ: (n: number) => {
      seqs.push(n);
    },
    SEQS: (_payload: null) => seqs,
    /** Open a raw websocket, attach a handler only later: what came first is replayed. */
    RAWLATE: async (payload: { peer: string }) => {
      const transport = await Transport.open(payload.peer, {
        purpose: "raw-hello",
        kinds: ["websocket"],
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      const socket = transport.connection as WebSocket;
      const first = await new Promise<string>((resolve) => {
        socket.onmessage = (event) => resolve(String(event.data));
      });
      transport.close("bye");
      return first;
    },
    /** Open a raw websocket transport and exchange one text message on the WebSocket itself. */
    RAWSOCKET: async (payload: { peer: string }) => {
      const transport = await Transport.open(payload.peer, {
        purpose: "raw-echo",
        kinds: ["websocket"],
      });
      const socket = transport.connection as WebSocket;
      const reply = new Promise<string>((resolve) => {
        socket.onmessage = (event) => resolve(String(event.data));
      });
      socket.send("plain text");
      const echoed = await reply;
      transport.close("bye");
      return {
        kind: transport.kind,
        isSocket: socket instanceof WebSocket,
        echoed,
      };
    },
    MULTISIGNAL: async (payload: { peer: string }) => {
      const transport = await Transport.open(payload.peer, {
        purpose: "multisig-test",
        kinds: ["multisig"],
      });
      const conn = transport.connection as {
        handshake: string[];
        trickle: string[];
      };
      for (let i = 0; i < 50 && conn.trickle.length < 2; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      transport.close("done");
      return { handshake: conn.handshake, trickle: conn.trickle };
    },
    /** Ask `peer` for its sequence, through whatever route this actor has to it. */
    ASKSEQS: (payload: { peer: string }) =>
      PostMan.PostMessage(
        { target: payload.peer, type: "SEQS", payload: null },
        true,
      ),
  } as const,
);
