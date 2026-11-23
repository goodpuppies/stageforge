/**
 * `messageport`: a MessageChannel between two thread actors of one process. Messages go worker to
 * worker without passing through the PostalService hub, and can transfer ArrayBuffers and ports.
 * The connection is the `MessagePort` itself.
 *
 * The listener creates the channel and transfers one port over `ctx.signal`. A raw MessagePort
 * gives no signal when the other end closes or its worker dies; the message layer
 * (`messages(transport)`) sends a close frame on a graceful close.
 */
import {
  closedSignal,
  type EstablishContext,
  type FrameLink,
  FrameSink,
  type KindConnection,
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
    async establish(ctx: EstablishContext): Promise<KindConnection> {
      if (ctx.side === "listener") {
        const { port1, port2 } = new MessageChannel();
        ctx.signal.send({ port: port2 }, [port2]);
        return portConnection(port1);
      }
      const message = await ctx.signal.recv();
      const port = (message as { port?: unknown } | null)?.port;
      if (!isMessagePort(port)) {
        throw new Error("messageport signal carries no MessagePort");
      }
      return portConnection(port);
    },
  };
}
