const BIGINT_TAG = "__websocket_worker_bigint__";
const BYTES_TAG = "__websocket_worker_bytes__";
const BUFFER_TAG = "__websocket_worker_buffer__";

const fromBase64Native = (Uint8Array as unknown as { fromBase64?: (text: string) => Uint8Array })
  .fromBase64;

function toBase64(bytes: Uint8Array): string {
  const native = (bytes as Uint8Array & { toBase64?: () => string }).toBase64;
  if (native) return native.call(bytes);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array {
  if (fromBase64Native) return fromBase64Native(text);
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * JSON wire format of the process-backed Worker transport and of remote carriers. BigInts,
 * Uint8Arrays and ArrayBuffers survive it (bytes as base64).
 */
export function encodeWebSocketWorkerMessage(value: unknown): string {
  const encoded = JSON.stringify(
    value,
    (_key, item) =>
      typeof item === "bigint"
        ? { [BIGINT_TAG]: item.toString() }
        : item instanceof Uint8Array
        ? { [BYTES_TAG]: toBase64(item) }
        : item instanceof ArrayBuffer
        ? { [BUFFER_TAG]: toBase64(new Uint8Array(item)) }
        : item,
  );
  if (encoded == null) {
    throw new DOMException(
      "Worker message is not serializable",
      "DataCloneError",
    );
  }
  return encoded;
}

export function decodeWebSocketWorkerMessage(text: string): unknown {
  return JSON.parse(text, (_key, item) => {
    if (item == null || typeof item !== "object" || Array.isArray(item)) return item;
    const keys = Object.keys(item);
    if (keys.length !== 1 || typeof item[keys[0]] !== "string") return item;
    switch (keys[0]) {
      case BIGINT_TAG:
        return BigInt(item[BIGINT_TAG]);
      case BYTES_TAG:
        return fromBase64(item[BYTES_TAG]);
      case BUFFER_TAG:
        return fromBase64(item[BUFFER_TAG]).buffer;
    }
    return item;
  });
}

export type WebSocketWorkerWireMessage =
  | { kind: "ready" }
  | { kind: "message"; data: unknown }
  | { kind: "messageerror"; message: string }
  | { kind: "error"; message: string; stack?: string }
  | { kind: "terminate" };
