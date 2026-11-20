// Needs --unstable-net (Deno's QUIC server) and openssl for the test certificate.
import { PostalService } from "../src/lib/PostalService.ts";
import type { ActorId } from "../src/lib/types.ts";
import {
  type WebTransportCertificate,
  webTransportTransport,
} from "../src/lib/Transport.ts";
import type { TransportFrame } from "../src/lib/transports/shared.ts";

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

/** ECDSA P-256, valid for days, not two weeks: what certificate pinning accepts. */
async function testCertificate(): Promise<WebTransportCertificate> {
  const dir = await Deno.makeTempDir({ prefix: "stageforge-wt-" });
  try {
    const { code, stderr } = await new Deno.Command("openssl", {
      args: [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-keyout",
        `${dir}/key.pem`,
        "-out",
        `${dir}/cert.pem`,
        "-days",
        "10",
        "-nodes",
        "-subj",
        "/CN=stageforge-test",
      ],
      stdout: "null",
      stderr: "piped",
    }).output();
    if (code !== 0) throw new Error(new TextDecoder().decode(stderr));
    return {
      cert: await Deno.readTextFile(`${dir}/cert.pem`),
      key: await Deno.readTextFile(`${dir}/key.pem`),
    };
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const certificate = await testCertificate();

Deno.test("webtransport: tokens are single use, frames cross, the session is the connection", async () => {
  const kind = webTransportTransport({ certificate });
  try {
    const listening = await kind.listen({});
    const first = await timeout(kind.connect(listening.descriptor, {}));
    const accepted = await timeout(listening.connection);
    assert(
      first.connection instanceof WebTransport,
      "the connection is the WebTransport session",
    );

    const got: TransportFrame[] = [];
    const arrived = new Promise<void>((resolve) => {
      accepted.frames!().onframe = (frame) => {
        got.push(frame);
        if (got.length === 3) resolve();
      };
    });
    const out = first.frames!();
    out.send({ t: "d", d: { big: 12345678901234567890n, text: "hi" } });
    out.send({ t: "d", d: new Uint8Array([1, 2, 250]) });
    out.send({ t: "d", d: "x".repeat(200_000) });
    await timeout(arrived);
    const [json, bytes, long] = got as Array<{ t: "d"; d: unknown }>;
    assert(
      (json.d as { big: bigint }).big === 12345678901234567890n,
      "BigInt survives",
    );
    assert(
      bytes.d instanceof ArrayBuffer &&
        [...new Uint8Array(bytes.d)].join() === "1,2,250",
      "bytes",
    );
    assert(long.d === "x".repeat(200_000), "a frame across many stream chunks");

    // A used token is refused at once: the connect fails or the session closes, never stays open.
    const outcome = await Promise.race([
      kind.connect(listening.descriptor, {}).then((second) =>
        second.closed.then(() => "closed")
      )
        .catch(() => "refused"),
      new Promise((resolve) => setTimeout(() => resolve("open"), 3000)),
    ]);
    assert(outcome !== "open", "a used token gets no session");

    first.close("bye");
    assert(
      await timeout(accepted.closed) !== undefined,
      "the other end sees the close",
    );
  } finally {
    await kind.shutdown();
  }
});

Deno.test("webtransport: actors negotiate it and run the message layer over it", async () => {
  PostalService.actors.clear();
  const postal = new PostalService();
  const call = <T>(target: ActorId, type: string, payload: unknown) =>
    timeout(postal.PostMessage({ target, type, payload }, true) as Promise<T>);
  const a = await postal.add("./actors/transportPeer.ts", import.meta.url);
  const b = await postal.add("./actors/transportPeer.ts", import.meta.url);
  try {
    await call(a, "USEWEBTRANSPORT", {});
    await call(b, "USEWEBTRANSPORT", { certificate });
    const messages = [{ hello: "world" }, "text", { bytes: [1, 2, 3, 250] }];
    const result = await call<{ kind: string; echoes: unknown[] }>(
      a,
      "ROUNDTRIP",
      {
        peer: b,
        kinds: ["webtransport"],
        messages,
      },
    );
    assert(result.kind === "webtransport", result.kind);
    assert(
      JSON.stringify(result.echoes) === JSON.stringify(messages),
      JSON.stringify(result.echoes),
    );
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
});
