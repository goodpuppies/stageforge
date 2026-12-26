/**
 * An actor as source code: the files of one folder and which of them is the actor's module. It
 * survives a structured clone, so it can be sent to another hub and started there.
 *
 * `PostMan.create(source)` writes it to a folder named by its content hash and starts the module
 * from there: compiled Deno programs only import `file:` URLs, and a new folder per version means
 * every module in it is loaded afresh. `PostMan.replace(actor, source)` swaps a running actor to
 * another version under the same id, keeping what its `__SNAPSHOT__` returns.
 *
 * Starting a source runs its code with this program's permissions. The hub only takes it from
 * local actors (a remote peer cannot address the hub); an actor that accepts sources from peers
 * has to decide whom it trusts.
 */
export type ActorSource = {
  /** Path of the actor's module among `files`. */
  entry: string;
  /** SHA-256 (hex) over the entry, paths and contents: {@link hashActorSource}. */
  hash: string;
  /** Sorted by path; `/`-separated and relative to the folder. */
  files: { path: string; data: Uint8Array }[];
};

const MAX_FILES = 256;
const MAX_BYTES = 64 * 1024 * 1024;

export function isActorSource(value: unknown): value is ActorSource {
  const source = value as Partial<ActorSource> | null;
  return typeof source === "object" && source !== null && typeof source.entry === "string" &&
    typeof source.hash === "string" && Array.isArray(source.files);
}

/** A plain relative path: nothing that could leave the folder, on any OS. */
function validPath(path: unknown): path is string {
  return typeof path === "string" && path.length > 0 && path.length < 512 &&
    // deno-lint-ignore no-control-regex
    !/[\\:*?"<>|\x00-\x1f]/.test(path) &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function check(entry: string, files: ActorSource["files"]): void {
  if (files.length > MAX_FILES) throw new Error(`actor source has too many files (${files.length})`);
  const seen = new Set<string>();
  let bytes = 0;
  for (const file of files) {
    if (!validPath(file?.path)) {
      throw new Error(`refusing actor source path ${JSON.stringify(file?.path)}`);
    }
    if (!(file.data instanceof Uint8Array)) throw new Error(`${file.path} has no contents`);
    // Case-insensitive file systems would let one file overwrite another.
    const key = file.path.toLowerCase();
    if (seen.has(key)) throw new Error(`actor source has ${file.path} twice`);
    seen.add(key);
    bytes += file.data.byteLength;
  }
  if (bytes > MAX_BYTES) throw new Error(`actor source is too large (${bytes} bytes)`);
  if (!files.some((file) => file.path === entry)) {
    throw new Error(`actor source has no ${JSON.stringify(entry)}`);
  }
}

function hex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function hashActorSource(
  entry: string,
  files: ActorSource["files"],
): Promise<string> {
  const list = [];
  for (const { path, data } of files) {
    list.push([path, hex(await crypto.subtle.digest("SHA-256", data as BufferSource))]);
  }
  const index = new TextEncoder().encode(JSON.stringify([entry, list]));
  return hex(await crypto.subtle.digest("SHA-256", index));
}

/** Reads the folder `dir`, leaving out hidden files, `node_modules` and tests. */
export async function readActorSource(dir: string | URL, entry: string): Promise<ActorSource> {
  const root = dir instanceof URL ? dir : toDirUrl(dir);
  const files: ActorSource["files"] = [];
  const walk = async (at: URL, prefix: string): Promise<void> => {
    for await (const item of Deno.readDir(at)) {
      if (item.name.startsWith(".") || item.name === "node_modules") continue;
      if (/[._]test\.[mc]?[jt]sx?$/.test(item.name)) continue;
      const url = new URL(encodeURIComponent(item.name) + (item.isDirectory ? "/" : ""), at);
      if (item.isDirectory) await walk(url, `${prefix}${item.name}/`);
      else if (item.isFile) {
        files.push({ path: prefix + item.name, data: await Deno.readFile(url) });
        if (files.length > MAX_FILES) throw new Error(`${root.href} has over ${MAX_FILES} files`);
      }
    }
  };
  await walk(new URL(root.href.endsWith("/") ? root.href : `${root.href}/`), "");
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  check(entry, files);
  return { entry, hash: await hashActorSource(entry, files), files };
}

/** Writes `source` under `root` unless that version is there already; returns its module's URL. */
export async function writeActorSource(source: ActorSource, root: string): Promise<string> {
  check(source.entry, source.files);
  const hash = await hashActorSource(source.entry, source.files);
  if (hash !== source.hash) throw new Error("actor source does not match its hash");
  const base = toDirUrl(root);
  const dir = new URL(`${hash.slice(0, 32)}/`, base);
  const module = new URL(source.entry.split("/").map(encodeURIComponent).join("/"), dir).href;
  try {
    await Deno.stat(dir);
    return module;
  } catch {
    // Not written yet.
  }
  // Written aside and renamed, so a folder with this name is always complete.
  const staging = new URL(`.${crypto.randomUUID()}/`, base);
  try {
    for (const { path, data } of source.files) {
      const file = new URL(path.split("/").map(encodeURIComponent).join("/"), staging);
      await Deno.mkdir(new URL("./", file), { recursive: true });
      await Deno.writeFile(file, data);
    }
    await Deno.rename(staging, dir);
  } catch (error) {
    await Deno.remove(staging, { recursive: true }).catch(() => {});
    // Another create of the same version may have finished first.
    if (!await Deno.stat(dir).then(() => true, () => false)) throw error;
  }
  return module;
}

function toDirUrl(path: string): URL {
  if (path.startsWith("file:")) return new URL(path.endsWith("/") ? path : `${path}/`);
  const normalized = path.replaceAll("\\", "/").replace(/\/+$/, "");
  const absolute = normalized.startsWith("/") ? normalized : `/${normalized}`;
  return new URL(`file://${absolute.split("/").map(encodeURIComponent).join("/").replace(/^\/([A-Za-z])%3A/, "/$1:")}/`);
}
