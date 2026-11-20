import { actorState, PostMan, Transport } from "../../src/mod.ts";

const state = actorState({ name: "transport-peer" });
const held = new Map<string, Transport>();
const closes: Array<{ id: string; reason?: string }> = [];
const seqs: number[] = [];

function remember(transport: Transport) {
  held.set(transport.id, transport);
  transport.onclose = (reason) => closes.push({ id: transport.id, reason });
}

new PostMan(
  state,
  {
    __INIT__: () => {
      // Echo every message back on the transport it came from.
      Transport.accept("echo", (transport) => {
        remember(transport);
        transport.onmessage = (data) => transport.send(data);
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
      const echoes: unknown[] = [];
      const done = new Promise<void>((resolve) => {
        transport.onmessage = (data) => {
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
          transport.send(bytes, [bytes.buffer]);
        } else transport.send(message);
      }
      await done;
      if (!payload.keep) transport.close("done");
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
      held.get(payload.id)?.close(payload.reason);
      return true;
    },
    CLOSES: (_payload: null) => closes,
    /** Record a sequence number; SEQS returns what arrived, in arrival order. */
    SEQ: (n: number) => {
      seqs.push(n);
    },
    SEQS: (_payload: null) => seqs,
    /** Ask `peer` for its sequence, through whatever route this actor has to it. */
    ASKSEQS: (payload: { peer: string }) =>
      PostMan.PostMessage(
        { target: payload.peer, type: "SEQS", payload: null },
        true,
      ),
  } as const,
);
