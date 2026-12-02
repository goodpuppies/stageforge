import { getLogger } from "@logtape/logtape";

const log = getLogger(["stageforge", "signaling"]);
import type { ActorId } from "./types.ts";

/**
 * A topic record, relayed verbatim by the topic server to every connected client.
 *
 * `routes` say how to reach the actor's process at all (a first, dumb connection). Only routes
 * that are safe to publish belong here, such as an iroh node id; better transports are
 * negotiated between the actors afterwards, never advertised. The server is public, keeps
 * nothing and is deliberately minimal, so it can be replaced by a DHT.
 */
export type TopicRecord = {
  type: "join" | "leave";
  topic: string;
  actorId: ActorId;
  routes: Array<{ transport: string; endpoint: unknown }>;
};

/**
 * An encrypted topic record for topics that have a shared symmetric key: `actorId` and `routes`
 * are sealed with AES-256-GCM (AAD = `stageforge:topic:v1|<type>|<topic>`), so the public topic
 * server only sees `{ type, topic, sealed }` and cannot inspect actor IDs, Iroh node IDs, or
 * forge join records.
 */
export type SealedTopicRecord = {
  type: "join" | "leave";
  topic: string;
  sealed: string;
};

export type WireTopicRecord = TopicRecord | SealedTopicRecord;

const topicTextEncoder = new TextEncoder();
const topicTextDecoder = new TextDecoder();

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") +
    "=".repeat((4 - (text.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function topicAad(type: TopicRecord["type"], topic: string): Uint8Array<ArrayBuffer> {
  const encoded = topicTextEncoder.encode(`stageforge:topic:v1|${type}|${topic}`);
  const buf = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  buf.set(encoded);
  return buf;
}

async function importTopicKey(keyBase64Url: string): Promise<CryptoKey> {
  const raw = fromBase64Url(keyBase64Url);
  if (raw.byteLength !== 32) {
    throw new Error(`topic key must be 32 bytes (got ${raw.byteLength})`);
  }
  return await crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function sealTopicRecord(
  record: TopicRecord,
  keyBase64Url: string,
): Promise<SealedTopicRecord> {
  const key = await importTopicKey(keyBase64Url);
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const plaintext = topicTextEncoder.encode(
    JSON.stringify({ actorId: record.actorId, routes: record.routes }),
  );
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: topicAad(record.type, record.topic) },
      key,
      plaintext,
    ),
  );
  const combined = new Uint8Array(iv.byteLength + ciphertext.byteLength);
  combined.set(iv, 0);
  combined.set(ciphertext, iv.byteLength);
  return {
    type: record.type,
    topic: record.topic,
    sealed: toBase64Url(combined),
  };
}

export async function unsealTopicRecord(
  record: SealedTopicRecord,
  keyBase64Url: string,
): Promise<TopicRecord | null> {
  try {
    const key = await importTopicKey(keyBase64Url);
    const combined = fromBase64Url(record.sealed);
    if (combined.byteLength <= 12 + 16) return null;
    const iv = combined.slice(0, 12);
    const ciphertext = combined.slice(12);
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: topicAad(record.type, record.topic) },
      key,
      ciphertext,
    );
    const parsed = JSON.parse(topicTextDecoder.decode(plaintext)) as Partial<TopicRecord> | null;
    if (!parsed || typeof parsed.actorId !== "string" || !Array.isArray(parsed.routes)) {
      return null;
    }
    return {
      type: record.type,
      topic: record.topic,
      actorId: parsed.actorId as ActorId,
      routes: parsed.routes,
    };
  } catch {
    return null;
  }
}

export function isTopicRecord(value: unknown): value is TopicRecord {
  const record = value as Partial<TopicRecord> | null;
  return !!record && (record.type === "join" || record.type === "leave") &&
    typeof record.topic === "string" && typeof record.actorId === "string" &&
    Array.isArray(record.routes);
}

export function isSealedTopicRecord(value: unknown): value is SealedTopicRecord {
  const record = value as Partial<SealedTopicRecord> | null;
  return !!record && (record.type === "join" || record.type === "leave") &&
    typeof record.topic === "string" && typeof record.sealed === "string" &&
    record.sealed.length > 0;
}

export function isWireTopicRecord(value: unknown): value is WireTopicRecord {
  return isSealedTopicRecord(value) || isTopicRecord(value);
}

/** Connection to the topic server: publishes records and hands every record heard to `onRecord`. */
export class SignalingClient {
  private ws: WebSocket | null = null;
  private connecting: Promise<void> | null = null;
  private readonly queue: string[] = [];
  onRecord: ((record: WireTopicRecord) => void) | null = null;

  constructor(private readonly serverUrl: string) {}

  connect(): Promise<void> {
    if (this.ws?.readyState === WebSocket.OPEN) return Promise.resolve();
    this.connecting ??= new Promise<void>((resolve) => {
      const ws = new WebSocket(this.serverUrl);
      this.ws = ws;
      ws.addEventListener("open", () => {
        log.info("Connected to signaling server {serverUrl}", { serverUrl: this.serverUrl });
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
        if (isWireTopicRecord(record)) this.onRecord?.(record);
      });
      ws.addEventListener("close", () => {
        log.info("Disconnected from signaling server {serverUrl}", { serverUrl: this.serverUrl });
        this.ws = null;
        this.connecting = null;
        resolve();
      });
      ws.addEventListener("error", () => {
        log.warning("Signaling server unreachable; topics stay local", {
          serverUrl: this.serverUrl,
        });
      });
    });
    return this.connecting;
  }

  publish(record: WireTopicRecord): void {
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
