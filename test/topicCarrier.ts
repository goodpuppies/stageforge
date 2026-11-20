/** A publishable WebSocket remote carrier for tests only (real deployments publish iroh ids). */
import { carrierFromWebSocket, type RemoteCarrierKind } from "../src/mod.ts";

export function testWebSocketCarrier(): RemoteCarrierKind {
  return {
    kind: "test-ws",
    publishable: true,
    listen(accept) {
      return new Promise((resolve) => {
        Deno.serve({
          hostname: "127.0.0.1",
          port: 0,
          onListen: ({ port }) => resolve({ url: `ws://127.0.0.1:${port}/` }),
        }, (request) => {
          const { socket, response } = Deno.upgradeWebSocket(request);
          accept(carrierFromWebSocket(socket));
          return response;
        });
      });
    },
    connect(endpoint) {
      const socket = new WebSocket((endpoint as { url: string }).url);
      return new Promise((resolve, reject) => {
        socket.onopen = () => resolve(carrierFromWebSocket(socket));
        socket.onerror = () => reject(new Error("test-ws connect failed"));
      });
    },
  };
}
