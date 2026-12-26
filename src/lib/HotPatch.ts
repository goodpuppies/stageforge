/**
 * Live patching: replace changed functions inside a running isolate, keeping its module
 * variables, closures, timers, sockets and child processes (Deno only).
 *
 * The main process emits the changed TypeScript to JavaScript exactly as Deno does
 * (`emitModule`, via `@deno/emit`), and each isolate that loaded the module applies it to
 * itself (`applyPatches`) through its own `node:inspector` session with V8's
 * `Debugger.setScriptSource`. Existing closures run the new code from their next call.
 *
 * V8 accepts changes to a module's top-level code but never re-runs it, so those would
 * silently not apply. `applyPatches` compares the module's shape (its AST with every function
 * reduced to its kind and name) before and after, and refuses a patch that changes it: new or
 * removed imports, exports, constants, handler entries. It also refuses one that changes
 * `__INIT__`, which already ran. Refused patches fall back to reloading the actor.
 */

export type PatchModule = { url: string; source: string };

export type PatchResult = {
  /**
   * `patched`: applied. `unchanged`: the loaded code already matches. `absent`: this isolate
   * never loaded the modules. `structural` / `blocked` / `error`: nothing was applied.
   */
  status:
    | "patched"
    | "unchanged"
    | "absent"
    | "structural"
    | "blocked"
    | "error";
  /** Why nothing was applied. */
  detail?: string;
  /** Names of the functions whose code changed. */
  functions?: string[];
};

/** Compiler options Deno emits with: from `deno.json` in `dir` or above, as Deno finds it. */
export async function denoCompilerOptions(
  dir = Deno.cwd(),
): Promise<Record<string, unknown>> {
  for (let at = dir;;) {
    for (const name of ["deno.json", "deno.jsonc"]) {
      try {
        const text = await Deno.readTextFile(`${at}/${name}`);
        const config = JSON.parse(stripJsonComments(text)) as {
          compilerOptions?: Record<string, unknown>;
        };
        const options = config.compilerOptions ?? {};
        const keep = [
          "jsx",
          "jsxImportSource",
          "jsxFactory",
          "jsxFragmentFactory",
          "experimentalDecorators",
          "emitDecoratorMetadata",
        ];
        return Object.fromEntries(
          Object.entries(options).filter(([key]) => keep.includes(key)),
        );
      } catch { /* not here */ }
    }
    const parent = at.replace(/[\\/][^\\/]*$/, "");
    if (!parent || parent === at) return {};
    at = parent;
  }
}

/** The JavaScript Deno runs for the TypeScript file at `path`. Throws if it does not parse. */
export async function emitModule(
  path: string,
  compilerOptions: Record<string, unknown> = {},
): Promise<string> {
  const url = toFileUrl(path);
  const source = await Deno.readTextFile(path);
  // Emit resolves imports even for one file: point every bare one somewhere harmless. The
  // output keeps the specifiers as written.
  const imports: Record<string, string> = {};
  for (const specifier of await bareImports(url)) {
    imports[specifier] = `file:///__external__/${
      encodeURIComponent(specifier)
    }`;
  }
  const { transpile } = await import("@deno/emit");
  const out = await transpile(url, {
    importMap: { imports },
    load: (specifier: string) =>
      Promise.resolve(
        specifier === url
          ? { kind: "module" as const, specifier, content: source }
          : { kind: "external" as const, specifier },
      ),
    compilerOptions: {
      ...compilerOptions,
      inlineSourceMap: false,
      sourceMap: false,
    },
  });
  const js = out.get(url);
  if (js === undefined) throw new Error(`emit produced nothing for ${path}`);
  return denoJsxImportPlacement(js);
}

/** Deno puts the automatic JSX runtime import on the first line; emit puts it after a
 * leading comment. V8 must see the same text, or every edit reads as a top-level change. */
function denoJsxImportPlacement(js: string): string {
  const match = js.match(
    /(?<=^|\*\/ )import \{[^}\n]*\} from "[^"\n]*\/jsx-(?:dev-)?runtime";\n/m,
  );
  if (!match || match.index === 0) return js;
  return match[0] + js.slice(0, match.index) +
    js.slice(match.index! + match[0].length);
}

async function bareImports(url: string): Promise<string[]> {
  const output = await new Deno.Command(Deno.execPath(), {
    args: ["info", "--json", "--no-npm", url],
    cwd: Deno.cwd(),
    stdout: "piped",
    stderr: "null",
  }).output();
  try {
    const info = JSON.parse(new TextDecoder().decode(output.stdout)) as {
      modules: { specifier: string; dependencies?: { specifier: string }[] }[];
    };
    const root = info.modules.find((module) => module.specifier === url);
    return (root?.dependencies ?? [])
      .map((dependency) => dependency.specifier)
      .filter((specifier) => !/^(\.|\/|[a-zA-Z][a-zA-Z+.-]*:)/.test(specifier));
  } catch {
    return [];
  }
}

/** Patch modules this isolate has loaded. All or nothing: a refused module applies none. */
export async function applyPatches(
  modules: PatchModule[],
): Promise<PatchResult> {
  const { Session } = await import("node:inspector");
  const session = new Session();
  const scripts = new Map<string, string>();
  const scriptsByBase = new Map<string, string>();
  const stripQuery = (u: string) => {
    const q = u.indexOf("?");
    return q >= 0 ? u.slice(0, q) : u;
  };
  session.on(
    "Debugger.scriptParsed",
    (message: { params: { url: string; scriptId: string } }) => {
      scripts.set(message.params.url, message.params.scriptId);
      scriptsByBase.set(stripQuery(message.params.url), message.params.scriptId);
    },
  );
  session.connect();
  // deno-lint-ignore no-explicit-any
  const post = (
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<any> =>
    new Promise((resolve, reject) =>
      session.post(
        method,
        params,
        (error: Error | null, result: unknown) =>
          error ? reject(error) : resolve(result),
      )
    );
  try {
    await post("Debugger.enable");
    const work: Array<{ url: string; scriptId: string; source: string }> = [];
    const functions = new Set<string>();
    let loaded = 0;
    for (const module of modules) {
      const scriptId = scripts.get(module.url) ?? scriptsByBase.get(stripQuery(module.url));
      if (!scriptId) continue;
      loaded++;
      const { scriptSource } = await post("Debugger.getScriptSource", {
        scriptId,
      });
      if (scriptSource === module.source) continue;
      const before = await shape(scriptSource as string);
      const after = await shape(module.source);
      if (before.skeleton !== after.skeleton) {
        return {
          status: "structural",
          detail: `${fileName(module.url)}: top-level code changed`,
        };
      }
      const changed = changedFunctions(before.functions, after.functions);
      if (changed.includes("__INIT__")) {
        return {
          status: "structural",
          detail: `${
            fileName(module.url)
          }: __INIT__ changed and has already run`,
        };
      }
      for (const name of changed) functions.add(name);
      work.push({ url: module.url, scriptId, source: module.source });
    }
    if (loaded === 0) return { status: "absent" };
    if (work.length === 0) return { status: "unchanged" };
    // Every setScriptSource that changes code, dry runs included, walks the whole heap: about
    // 2 s per call on a 200 MB heap, with the isolate frozen. A refused call applies nothing, so
    // only several modules need a dry run first, to apply all or none.
    if (work.length > 1) {
      for (const item of work) {
        const result = await post("Debugger.setScriptSource", {
          scriptId: item.scriptId,
          scriptSource: item.source,
          dryRun: true,
        });
        const failed = refusal(result);
        if (failed) {
          return {
            status: failed.status,
            detail: `${fileName(item.url)}: ${failed.detail}`,
          };
        }
      }
    }
    for (const [index, item] of work.entries()) {
      const result = await post("Debugger.setScriptSource", {
        scriptId: item.scriptId,
        scriptSource: item.source,
      });
      const failed = refusal(result);
      if (failed) {
        // The first call applied nothing; after a dry run passed, a later refusal is not
        // expected and leaves the earlier modules applied.
        return {
          status: index === 0 ? failed.status : "error",
          detail: `${fileName(item.url)}: ${failed.detail}`,
        };
      }
    }
    return { status: "patched", functions: [...functions] };
  } catch (error) {
    return {
      status: "error",
      detail: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await post("Debugger.disable").catch(() => {});
    session.disconnect();
  }
}

function refusal(
  result: {
    status?: string;
    exceptionDetails?: { text?: string; lineNumber?: number };
  },
): { status: "blocked" | "error"; detail: string } | null {
  if (result.exceptionDetails) {
    return {
      status: "error",
      detail: `${result.exceptionDetails.text ?? "compile error"} (line ${
        (result.exceptionDetails.lineNumber ?? 0) + 1
      })`,
    };
  }
  if (!result.status || result.status === "Ok") return null;
  if (result.status.startsWith("Blocked")) {
    return { status: "blocked", detail: `V8: ${result.status}` };
  }
  return { status: "error", detail: `V8: ${result.status}` };
}

type AstNode = {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
};

const FUNCTIONS = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

/**
 * A module's shape: its AST with each function reduced to kind and name (positions and
 * comments dropped), and the source of each named function.
 */
async function shape(
  js: string,
): Promise<{ skeleton: string; functions: Map<string, string[]> }> {
  const { parse } = await import("acorn");
  const ast = parse(js, {
    ecmaVersion: "latest",
    sourceType: "module",
  }) as unknown as AstNode;
  const functions = new Map<string, string[]>();
  const visit = (node: unknown, name: string | null): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, null);
      return;
    }
    const n = node as AstNode;
    if (FUNCTIONS.has(n.type)) {
      const key = name ?? (n.id as { name?: string } | null)?.name ??
        "(anonymous)";
      const list = functions.get(key) ?? [];
      list.push(js.slice(n.start, n.end));
      functions.set(key, list);
    }
    for (const [field, value] of Object.entries(n)) {
      if (!value || typeof value !== "object") continue;
      visit(value, childName(n, field));
    }
  };
  visit(ast, null);
  const skeleton = JSON.stringify(ast, function (key, value) {
    if (key === "start" || key === "end" || key === "loc" || key === "range") {
      return undefined;
    }
    // A BigInt literal (`0n`) parses to a bigint value, which JSON cannot hold.
    if (typeof value === "bigint") return `${value}n`;
    if (
      value && typeof value === "object" &&
      FUNCTIONS.has((value as AstNode).type)
    ) {
      const fn = value as AstNode & {
        id?: { name?: string } | null;
        async?: boolean;
        generator?: boolean;
      };
      return {
        type: fn.type,
        id: fn.id?.name ?? null,
        async: fn.async,
        generator: fn.generator,
      };
    }
    return value;
  });
  return { skeleton, functions };
}

/** The name a function under `parent.field` goes by: its variable, property or method. */
function childName(parent: AstNode, field: string): string | null {
  const keyName = (key: unknown) => {
    const k = key as { type?: string; name?: string; value?: unknown } | null;
    return k?.type === "Identifier"
      ? k.name ?? null
      : k?.type === "Literal"
      ? String(k.value)
      : null;
  };
  if (parent.type === "VariableDeclarator" && field === "init") {
    return keyName(parent.id);
  }
  if (
    (parent.type === "Property" || parent.type === "MethodDefinition" ||
      parent.type === "PropertyDefinition") && field === "value"
  ) return keyName(parent.key);
  if (parent.type === "AssignmentExpression" && field === "right") {
    const left = parent.left as { type?: string; property?: unknown } | null;
    return left?.type === "MemberExpression"
      ? keyName(left.property)
      : keyName(left);
  }
  return null;
}

function changedFunctions(
  before: Map<string, string[]>,
  after: Map<string, string[]>,
): string[] {
  const changed: string[] = [];
  for (const [name, sources] of after) {
    const old = before.get(name) ?? [];
    if (
      old.length !== sources.length ||
      old.some((source, i) => source !== sources[i])
    ) {
      changed.push(name);
    }
  }
  return changed;
}

function stripJsonComments(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === "\\") i++;
      }
      out += text.slice(start, i + 1);
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i < 0) break;
      i++;
    } else out += c;
  }
  // Trailing commas.
  return out.replace(/,(\s*[}\]])/g, "$1");
}

function toFileUrl(path: string): string {
  if (path.startsWith("file:")) return path;
  const normalized = path.replaceAll("\\", "/");
  return new URL(
    `file://${normalized.startsWith("/") ? "" : "/"}${
      normalized.split("/").map(encodeURIComponent).join("/")
    }`,
  ).href;
}

function fileName(url: string): string {
  return decodeURIComponent(url.split("/").pop() ?? url);
}
