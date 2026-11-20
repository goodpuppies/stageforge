import { LogChannel } from "@mommysgoodpuppy/logchannel";
import type { ActorId } from "./types.ts";

/**
 * A topic record, relayed verbatim by the topic server to every connected client.
 *
 * `routes` say how to reach the actor's hub at all (a first, dumb connection). Only routes that
 * are safe to publish belong here, such as an iroh node id; better transports are negotiated
 * over the resulting link, never advertised. The server is public and deliberately minimal, so
 * it can be replaced by a DHT.
 */
export type TopicRecord = {
  type: "join" | "leave";
  topic: string;
  actorId: ActorId;
  hub: ActorId;
  routes: Array<{ transport: string; endpoint: unknown }>;
};

function isTopicRecord(value: unknown): value is TopicRecord {
  const record = value as Partial<TopicRecord> | null;
  return !!record && (record.type === "join" || record.type === "leave") &&
    typeof record.topic === "string" && typeof record.actorId === "string" &&
    typeof record.hub === "string" && Array.isArray(record.routes);
}

/** Connection to the topic server: publishes records and hands every record heard to `onRecord`. */
export class SignalingClient {
  private ws: WebSocket | null = null;
  private connecting: Promise<void> | null = null;
  private readonly queue: string[] = [];
  onRecord: ((record: TopicRecord) => void) | null = null;

  constructor(private readonly serverUrl: string) {}

  connect(): Promise<void> {
    if (this.ws?.readyState === WebSocket.OPEN) return Promise.resolve();
    this.connecting ??= new Promise<void>((resolve) => {
      const ws = new WebSocket(this.serverUrl);
      this.ws = ws;
      ws.addEventListener("open", () => {
        LogChannel.log("signaling", "Connected to signaling server");
        for (const text of this.queue.splice(0)) ws.send(text);
        resolve();
      });
      ws.addEventListener("message", (event) => {
        let record: unknown;
        try {
          record = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (isTopicRecord(record)) this.onRecord?.(record);
      });
      ws.addEventListener("close", () => {
        LogChannel.log("signaling", "Disconnected from signaling server");
        this.ws = null;
        this.connecting = null;
        resolve();
      });
      ws.addEventListener("error", () => {
        LogChannel.error(
          "default",
          "Signaling server unreachable; topics stay local",
        );
      });
    });
    return this.connecting;
  }

  publish(record: TopicRecord): void {
    const text = JSON.stringify(record);
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(text);
      return;
    }
    this.queue.push(text);
    void this.connect();
  }

  close(): void {
    this.ws?.close();
    this.ws = null;
    this.connecting = null;
  }
}
