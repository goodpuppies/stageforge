import { PostalService } from "../src/lib/PostalService.ts";
import { IPCWorker } from "../src/lib/IPCWorker.ts";
import type { ActorId } from "../src/lib/types.ts";
import {
  type EstablishContext,
  messages as transportMessages,
  relation,
  Transport,
  type TransportSignal,
  webSocketTransport,
} from "../src/lib/Transport.ts";
import { System } from "../src/lib/types.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function timeout<T>(promise: Promise<T>, milliseconds = 10_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Timed out after ${milliseconds}ms`)),
        milliseconds,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

type RoundTrip = { kind: string; id: string; echoes: unknown[] };

async function withPeers(
  kinds: [string | undefined, string | undefined],
  run: (postal: PostalService, a: ActorId, b: ActorId) => Promise<void>,
) {
  PostalService.actors.clear();
  const postal = new PostalService();
  postal.registerWorker("process", IPCWorker);
  const a = await timeout(
    postal.add(
      "./actors/transportPeer.ts",
      import.meta.url,
      undefined,
      kinds[0],
    ),
    20_000,
  );
  const b = await timeout(
    postal.add(
      "./actors/transportPeer.ts",
      import.meta.url,
      undefined,
      kinds[1],
    ),
    20_000,
  );
  try {
    await run(postal, a, b);
  } finally {
    for (const id of [a, b]) {
      await timeout(
        postal.PostMessage(
          { target: id, type: "SHUTDOWN", payload: null },
          true,
        ),
        5_000,
      )
        .catch(() => {});
      PostalService.actors.get(id)?.worker.terminate();
    }
    PostalService.actors.clear();
  }
}

const call = <T>(
  postal: PostalService,
  target: ActorId,
  type: string,
  payload: unknown,
) => timeout(postal.PostMessage({ target, type, payload }, true) as Promise<T>);

const messages = [{ hello: "world", n: 3 }, "text", { bytes: [1, 2, 3, 250] }];

Deno.test("thread actors negotiate a messageport and exchange data, bytes included", async () => {
  await withPeers([undefined, undefined], async (postal, a, b) => {
    const result = await call<RoundTrip>(postal, a, "ROUNDTRIP", {
      peer: b,
      messages,
    });
    assert(
      result.kind === "messageport",
      `expected messageport, got ${result.kind}`,
    );
    assert(
      JSON.stringify(result.echoes) === JSON.stringify(messages),
      JSON.stringify(result.echoes),
    );
  });
});

Deno.test("websocket can be requested between thread actors", async () => {
  await withPeers([undefined, undefined], async (postal, a, b) => {
    const result = await call<RoundTrip>(postal, a, "ROUNDTRIP", {
      peer: b,
      kinds: ["websocket"],
      messages: [...messages, { big: 12345678901234567890n }],
    });
    assert(
      result.kind === "websocket",
      `expected websocket, got ${result.kind}`,
    );
    const echoes = result.echoes as Array<Record<string, unknown>>;
    assert(
      echoes[2] && JSON.stringify(echoes[2]) === JSON.stringify(messages[2]),
      "binary echo",
    );
    assert(
      echoes[3].big === 12345678901234567890n,
      "BigInt survives the websocket",
    );
  });
});

Deno.test("a thread actor and a process actor fall back to websocket", async () => {
  await withPeers([undefined, "process"], async (postal, a, b) => {
    const result = await call<RoundTrip>(postal, a, "ROUNDTRIP", {
      peer: b,
      messages,
    });
    assert(
      result.kind === "websocket",
      `expected websocket, got ${result.kind}`,
    );
    assert(
      JSON.stringify(result.echoes) === JSON.stringify(messages),
      JSON.stringify(result.echoes),
    );
    // And the other direction: the process actor initiates.
    const back = await call<RoundTrip>(postal, b, "ROUNDTRIP", {
      peer: a,
      messages,
    });
    assert(back.kind === "websocket", `expected websocket, got ${back.kind}`);
  });
});

for (const kind of ["messageport", "websocket"]) {
  Deno.test(`${kind}: closing one end closes the other with the reason`, async () => {
    await withPeers([undefined, undefined], async (postal, a, b) => {
      const result = await call<RoundTrip>(postal, a, "ROUNDTRIP", {
        peer: b,
        kinds: [kind],
        messages: ["x"],
        keep: true,
      });
      await call(postal, a, "CLOSE", { id: result.id, reason: "bye" });
      let closes: Array<{ id: string; reason?: string }> = [];
      for (let i = 0; i < 50 && closes.length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        closes = await call(postal, b, "CLOSES", null);
      }
      assert(
        closes.length === 1 && closes[0].id === result.id,
        JSON.stringify(closes),
      );
      assert(closes[0].reason === "bye", `reason: ${closes[0].reason}`);
    });
  });
}

Deno.test("an offer for a purpose nobody accepts fails at the initiator", async () => {
  await withPeers([undefined, undefined], async (postal, a, b) => {
    const error = await call<string>(postal, a, "OPENBAD", { peer: b });
    assert(error.includes("No transport acceptor"), error);
  });
});

Deno.test("websocket tokens are single use", async () => {
  const kind = webSocketTransport();
  let capturedDescriptor: unknown;
  const makePair = (): [TransportSignal, TransportSignal] => {
    const mk = () => {
      const q: unknown[] = [];
      const w: Array<(v: unknown) => void> = [];
      let peer!: { push(v: unknown): void };
      const controller = new AbortController();
      const sig: TransportSignal & { push(v: unknown): void } = {
        onmessage: null,
        abort: controller.signal,
        send(v) {
          peer.push(v);
        },
        recv() {
          if (q.length) return Promise.resolve(q.shift()!);
          return new Promise((r) => w.push(r));
        },
        push(v) {
          if (w.length) w.shift()!(v);
          else if (sig.onmessage) sig.onmessage(v);
          else q.push(v);
        },
      };
      return { sig, setPeer: (p: { push(v: unknown): void }) => (peer = p) };
    };
    const a = mk();
    const b = mk();
    a.setPeer(b.sig);
    b.setPeer(a.sig);
    return [a.sig, b.sig];
  };
  try {
    const [listenSig, connectSig] = makePair();
    const origSend = listenSig.send.bind(listenSig);
    listenSig.send = (data) => {
      capturedDescriptor = data;
      origSend(data);
    };
    const ctx = (side: "listener" | "connector", signal: TransportSignal): EstablishContext => ({
      id: "t1",
      role: side === "listener" ? "responder" : "initiator",
      side,
      purpose: "test",
      params: {},
      signal,
    });
    const [accepted, first] = await Promise.all([
      kind.establish(ctx("listener", listenSig)),
      kind.establish(ctx("connector", connectSig)),
    ]);
    // Replaying the same descriptor to a second connector must be refused.
    const [, replaySig] = makePair();
    const replayController = new AbortController();
    const replayConn: TransportSignal = {
      onmessage: null,
      abort: replayController.signal,
      send() {},
      recv: () => Promise.resolve(capturedDescriptor),
    };
    void replaySig;
    let refused: unknown;
    try {
      await kind.establish(ctx("connector", replayConn));
    } catch (error) {
      refused = error;
    }
    assert(
      refused instanceof Error && refused.message.includes("refused"),
      String(refused),
    );
    assert(first.connection instanceof WebSocket, "the connection is the WebSocket");
    first.close();
    accepted.close();
  } finally {
    await kind.shutdown();
  }
});

Deno.test("multi-round-trip and ongoing signaling work over establish(ctx)", async () => {
  await withPeers([undefined, undefined], async (postal, a, b) => {
    const result = await call<{ handshake: string[]; trickle: string[] }>(
      postal,
      a,
      "MULTISIGNAL",
      { peer: b },
    );
    assert(
      JSON.stringify(result.handshake) === JSON.stringify(["offer", "answer", "ack"]),
      `handshake: ${JSON.stringify(result.handshake)}`,
    );
    assert(
      JSON.stringify(result.trickle) === JSON.stringify(["cand-1", "cand-2"]),
      `trickle: ${JSON.stringify(result.trickle)}`,
    );
  });
});

Deno.test("a raw websocket transport is the WebSocket itself", async () => {
  await withPeers([undefined, undefined], async (postal, a, b) => {
    const result = await call<{ kind: string; isSocket: boolean; echoed: string }>(
      postal,
      a,
      "RAWSOCKET",
      { peer: b },
    );
    assert(result.kind === "websocket", result.kind);
    assert(result.isSocket, "connection is a WebSocket");
    assert(result.echoed === "PLAIN TEXT", result.echoed);
  });
});

Deno.test("a websocket keeps messages sent before the handler is set", async () => {
  await withPeers([undefined, undefined], async (postal, a, b) => {
    const first = await call<string>(postal, a, "RAWLATE", { peer: b });
    assert(first === "hello first", first);
  });
});

Deno.test("System proto-actor accepts custom handlers and negotiates messageport transports", async () => {
  PostalService.actors.clear();
  const postal = new PostalService({
    PING_SYSTEM: (payload: { value: string }) => `pong:${payload.value}`,
  });
  const unsub = Transport.accept("echo", (transport) => {
    const m = transportMessages(transport);
    m.onmessage = (data) => m.send(data);
  });
  const peer = await timeout(
    postal.add("./actors/transportPeer.ts", import.meta.url),
    20_000,
  );
  try {
    // Worker -> System: messageport transport negotiated cleanly.
    const fromWorker = await call<RoundTrip>(postal, peer, "ROUNDTRIP", {
      peer: System,
      messages: [{ from: "worker" }, { bytes: [9, 8, 7] }],
    });
    assert(
      fromWorker.kind === "messageport",
      `expected messageport, got ${fromWorker.kind}`,
    );
    assert(
      JSON.stringify(fromWorker.echoes) ===
        JSON.stringify([{ from: "worker" }, { bytes: [9, 8, 7] }]),
      JSON.stringify(fromWorker.echoes),
    );

    // System -> Worker: messageport transport negotiated cleanly in reverse.
    const toWorker = await timeout(
      Transport.open(peer, { purpose: "echo" }),
    );
    assert(
      toWorker.kind === "messageport",
      `expected messageport, got ${toWorker.kind}`,
    );
    const m = transportMessages(toWorker);
    const echoed = await timeout(
      new Promise<unknown>((resolve) => {
        m.onmessage = (data) => resolve(data);
        m.send({ from: "system" });
      }),
    );
    assert(
      JSON.stringify(echoed) === JSON.stringify({ from: "system" }),
      JSON.stringify(echoed),
    );
    m.close("done");
  } finally {
    unsub();
    await timeout(
      postal.PostMessage({ target: peer, type: "SHUTDOWN", payload: null }, true),
      5_000,
    ).catch(() => {});
    PostalService.actors.get(peer)?.worker.terminate();
    PostalService.actors.clear();
  }
});

Deno.test("locality relation", () => {
  const p = { runtime: "deno" as const, host: "h", process: "h:1:9" };
  assert(relation(p, { ...p }) === "process", "same process");
  assert(relation(p, { ...p, process: "h:2:9" }) === "host", "same host");
  assert(
    relation(p, { ...p, host: "g", process: "g:1:9" }) === "network",
    "other host",
  );
  assert(
    relation(p, { runtime: "browser", host: null, process: "browser:x" }) ===
      "network",
    "browser",
  );
});
