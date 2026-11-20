/**
 * `messageport`: a MessageChannel between two thread actors of one process. Messages go worker to
 * worker without passing through the PostalService hub, and can transfer ArrayBuffers and ports.
 *
 * The initiator listens: it creates the channel and transfers one port inside `TRANSPORTCONNECT`
 * (a reply cannot transfer). MessagePorts give no signal when the other side's worker dies, so an
 * abrupt termination is only noticed by the actor that terminated; graceful shutdown sends a close
 * frame.
 */
import {
  FrameSink,
  type ListenResult,
  type TransportFrame,
  type TransportKind,
  type TransportLink,
} from "./shared.ts";

class PortLink extends FrameSink implements TransportLink {
  onclose: ((reason?: string) => void) | null = null;
  constructor(private readonly port: MessagePort) {
    super();
    port.onmessage = (event) => this.deliver(event.data as TransportFrame);
    port.onmessageerror = () =>
      this.onclose?.("message could not be deserialized");
    port.start();
  }
  send(frame: TransportFrame, transfer?: Transferable[]): void {
    this.port.postMessage(frame, transfer ?? []);
  }
  close(): void {
    this.port.onmessage = null;
    this.port.close();
  }
}

function isMessagePort(value: unknown): value is MessagePort {
  return typeof MessagePort !== "undefined" && value instanceof MessagePort;
}

export function messagePortTransport(): TransportKind {
  return {
    kind: "messageport",
    preferListener: "initiator",
    listenReach: () => typeof MessageChannel === "undefined" ? null : "process",
    connectReach: () =>
      typeof MessageChannel === "undefined" ? null : "process",
    listen(): Promise<ListenResult> {
      const { port1, port2 } = new MessageChannel();
      return Promise.resolve({
        descriptor: { port: port2 },
        transfer: [port2],
        link: Promise.resolve(new PortLink(port1)),
        cancel: () => port1.close(),
      });
    },
    connect(descriptor: unknown): Promise<TransportLink> {
      const port = (descriptor as { port?: unknown } | null)?.port;
      if (!isMessagePort(port)) {
        return Promise.reject(
          new Error("messageport descriptor carries no MessagePort"),
        );
      }
      return Promise.resolve(new PortLink(port));
    },
  };
}
