/**
 * `messageport`: a MessageChannel between two thread actors of one process. Messages go worker to
 * worker without passing through the PostalService hub, and can transfer ArrayBuffers and ports.
 * The connection is the `MessagePort` itself.
 *
 * The initiator listens: it creates the channel and transfers one port inside `TRANSPORTCONNECT`
 * (a reply cannot transfer). A raw MessagePort gives no signal when the other end closes or its
 * worker dies; the message layer (`messages(transport)`) sends a close frame on a graceful close.
 */
import {
  closedSignal,
  FrameSink,
  type FrameLink,
  type KindConnection,
  type ListenResult,
  type TransportFrame,
  type TransportKind,
} from "./shared.ts";

class PortFrames extends FrameSink implements FrameLink {
  constructor(private readonly port: MessagePort) {
    super();
    port.onmessage = (event) => this.deliver(event.data as TransportFrame);
  }
  send(frame: TransportFrame, transfer?: Transferable[]): void {
    this.port.postMessage(frame, transfer ?? []);
  }
}

function portConnection(port: MessagePort): KindConnection<MessagePort> {
  const { closed, end } = closedSignal();
  let frames: PortFrames | null = null;
  // Where the platform reports the other end closing (newer browsers), use it.
  port.addEventListener("close", () => end("port closed"));
  port.onmessageerror = () => end("message could not be deserialized");
  return {
    connection: port,
    closed,
    close(reason) {
      port.onmessage = null;
      port.close();
      end(reason);
    },
    frames: () => frames ??= new PortFrames(port),
  };
}

function isMessagePort(value: unknown): value is MessagePort {
  return typeof MessagePort !== "undefined" && value instanceof MessagePort;
}

export function messagePortTransport(): TransportKind {
  const available = () => typeof MessageChannel === "undefined" ? null : "process" as const;
  return {
    kind: "messageport",
    preferListener: "initiator",
    listenReach: available,
    connectReach: available,
    listen(): Promise<ListenResult> {
      const { port1, port2 } = new MessageChannel();
      return Promise.resolve({
        descriptor: { port: port2 },
        transfer: [port2],
        connection: Promise.resolve(portConnection(port1)),
        cancel: () => port1.close(),
      });
    },
    connect(descriptor: unknown): Promise<KindConnection> {
      const port = (descriptor as { port?: unknown } | null)?.port;
      if (!isMessagePort(port)) {
        return Promise.reject(new Error("messageport descriptor carries no MessagePort"));
      }
      return Promise.resolve(portConnection(port));
    },
  };
}
