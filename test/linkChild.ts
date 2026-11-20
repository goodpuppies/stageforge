/** A second hub for link tests: one transportPeer actor, linked back to the test over a socket. */
import {
  type Carrier,
  carrierFromWebSocket,
  PostalService,
} from "../src/mod.ts";

/** Deliver a carrier's frames late (in order), like a slow relay path. */
function delayed(carrier: Carrier, ms: number): Carrier {
  if (ms <= 0) return carrier;
  // Close is queued behind the data too: an ordered transport reports it after the last frame.
  let onmessage: ((data: unknown) => void) | null = null;
  let onclose: ((reason?: string) => void) | null = null;
  let tail = Promise.resolve();
  const later = (run: () => void) => {
    tail = tail.then(() => new Promise((resolve) => setTimeout(resolve, ms)))
      .then(run);
  };
  carrier.onmessage = (data) => later(() => onmessage?.(data));
  carrier.onclose = (reason) => later(() => onclose?.(reason));
  return {
    send: (data) => carrier.send(data),
    get onmessage() {
      return onmessage;
    },
    set onmessage(handler) {
      onmessage = handler;
    },
    get onclose() {
      return onclose;
    },
    set onclose(handler) {
      onclose = handler;
    },
    close: (reason) => carrier.close(reason),
  };
}

const postal = new PostalService();
const actor = await postal.add("./actors/transportPeer.ts", import.meta.url);
const socket = new WebSocket(Deno.args[0]);
const delayMs = Number(Deno.args[1] ?? 0);
const link = await postal.link(delayed(carrierFromWebSocket(socket), delayMs));
// Tell the parent which actor to route to, as an ordinary message to its hub.
link.post({
  address: { fm: actor, to: link.remoteHub! },
  type: "CHILDREADY",
  payload: { actor, hub: postal.id },
});
const hubFunctions = postal.functions as Record<
  string,
  (p: unknown) => unknown
>;
hubFunctions.DOUPGRADE = async () => {
  await link.upgrade({ kinds: ["websocket"] });
  return true;
};
hubFunctions.LINKSTATS = () => ({
  epoch: link.epoch,
  heldFrames: link.heldFrames,
});
const reason = await link.closed;
console.log(`[linkChild] link closed: ${reason}`);
Deno.exit(0);
