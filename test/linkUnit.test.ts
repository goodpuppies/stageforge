/** PeerLink's switch protocol with in-memory carriers whose delivery order the test controls. */
import { type Carrier, type LinkHost, PeerLink } from "../src/lib/Link.ts";
import { type ActorId, createActorId, type Message } from "../src/lib/types.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** One direction's queue is drained only by `flush`, so tests choose the interleaving. */
class ManualCarrier implements Carrier {
  onmessage: ((data: unknown) => void) | null = null;
  onclose: ((reason?: string) => void) | null = null;
  peer!: ManualCarrier;
  inbox: Array<{ data?: unknown; close?: string }> = [];
  closed = false;
  send(data: unknown) {
    if (this.closed) throw new Error("send on closed carrier");
    this.peer.inbox.push({ data: structuredClone(data) });
  }
  close(reason = "closed") {
    if (this.closed) return;
    this.closed = true;
    this.peer.inbox.push({ close: reason });
  }
  /** Deliver up to `count` queued items. */
  flush(count = Infinity) {
    while (count-- > 0 && this.inbox.length > 0) {
      const item = this.inbox.shift()!;
      if (item.close !== undefined) this.onclose?.(item.close);
      else this.onmessage?.(item.data);
    }
  }
}

function pair(): [ManualCarrier, ManualCarrier] {
  const a = new ManualCarrier();
  const b = new ManualCarrier();
  a.peer = b;
  b.peer = a;
  return [a, b];
}

function host(name: string) {
  const routes = new Set<ActorId>();
  const delivered: Message[] = [];
  const h: LinkHost & { routes: Set<ActorId>; delivered: Message[] } = {
    id: createActorId(`${name}@${crypto.randomUUID()}`),
    routes,
    delivered,
    transportEndpoint: () => {
      throw new Error("not used");
    },
    hasRoute: (id) => routes.has(id),
    attachProxy: (id) => {
      routes.add(id);
      return id;
    },
    detachProxy: (id) => routes.delete(id),
    deliver: (message) => {
      delivered.push(message);
      return Promise.resolve();
    },
    forgetLink: () => {},
  };
  return h;
}

const msg = (n: number): Message => ({
  address: { fm: "SYSTEM" as ActorId, to: "x@0" as ActorId },
  type: "SEQ",
  payload: n,
});

async function linked() {
  const [ca, cb] = pair();
  const ha = host("a");
  const hb = host("b");
  const a = new PeerLink(ha, ca);
  const b = new PeerLink(hb, cb);
  ca.flush();
  cb.flush();
  await Promise.all([a.ready(), b.ready()]);
  return { a, b, ha, hb, ca, cb };
}

const seqs = (h: { delivered: Message[] }) => h.delivered.map((m) => m.payload);

Deno.test("frames on a new carrier wait for the old carrier's switch marker", async () => {
  const { a, b, hb, cb } = await linked();
  a.post(msg(1));
  a.post(msg(2));
  const [na, nb] = pair();
  a.adopt(na);
  b.adopt(nb);
  a.post(msg(3));
  a.post(msg(4));
  nb.flush(); // 3 and 4 arrive first on the new carrier
  assert(seqs(hb).length === 0, "held until the old carrier is left");
  assert(b.heldFrames === 2, `held ${b.heldFrames}`);
  cb.flush(); // 1, 2, then the switch marker
  assert(JSON.stringify(seqs(hb)) === "[1,2,3,4]", JSON.stringify(seqs(hb)));
  assert(cb.closed, "old carrier retired on b");
});

Deno.test("a switch marker that beats our own adoption does not close the link", async () => {
  const { a, b, hb, ha, cb, ca } = await linked();
  const [na, nb] = pair();
  a.adopt(na);
  a.post(msg(1));
  cb.flush(); // b sees a's switch marker before b has adopted anything
  assert(!b.isClosed, "link still open");
  b.post(msg(10)); // still sent on the old carrier, which a has not retired yet
  b.adopt(nb);
  b.post(msg(11));
  nb.flush(); // a's msg 1 on the new carrier: deliverable immediately
  assert(JSON.stringify(seqs(hb)) === "[1]", JSON.stringify(seqs(hb)));
  na.flush(); // b's 11 on the new carrier: a must hold it behind 10
  assert(seqs(ha).length === 0, "a holds b's new-carrier frames");
  ca.flush(); // 10, then b's switch marker
  assert(JSON.stringify(seqs(ha)) === "[10,11]", JSON.stringify(seqs(ha)));
  assert(!a.isClosed && !b.isClosed, "both open");
  assert(ca.closed && cb.closed, "old carrier retired on both sides");
});

Deno.test("a carrier closing without a switch marker takes the link and its routes down", async () => {
  const { b, hb, ca, cb } = await linked();
  assert(hb.routes.size > 0, "remote hub route attached");
  ca.close("network gone");
  cb.flush();
  assert(b.isClosed, "link closed");
  assert((hb.routes.size as number) === 0, "routes detached");
  assert((await b.closed)?.includes("network gone"), "reason kept");
});

Deno.test("messages from unknown remote actors attach a route for replies", async () => {
  const { a, hb, cb } = await linked();
  const remote = createActorId(`remote@${crypto.randomUUID()}`);
  a.post({ ...msg(1), address: { fm: remote, to: "x@0" as ActorId } });
  cb.flush();
  assert(hb.routes.has(remote), "sender route attached");
});

/** Delivers on a microtask, for tests that need no control over ordering. */
function autoPair(): [Carrier, Carrier] {
  const make = () => ({
    onmessage: null as ((data: unknown) => void) | null,
    onclose: null as ((reason?: string) => void) | null,
    peer: null as unknown as {
      onmessage: ((d: unknown) => void) | null;
      onclose: ((r?: string) => void) | null;
    },
    closed: false,
    send(data: unknown) {
      const copy = structuredClone(data);
      queueMicrotask(() => this.peer.onmessage?.(copy));
    },
    close(reason?: string) {
      if (this.closed) return;
      this.closed = true;
      queueMicrotask(() => this.peer.onclose?.(reason));
    },
  });
  const a = make();
  const b = make();
  a.peer = b;
  b.peer = a;
  return [a, b];
}

Deno.test("two links to one hub: the one dialed by the smaller hub id is kept, routes move to it", async () => {
  const { PostalService } = await import("../src/lib/PostalService.ts");
  PostalService.actors.clear();
  const postal = new PostalService();
  const remote = host("remote");
  const [a1, r1] = autoPair();
  const [a2, r2] = autoPair();
  // Link 1: the remote dialed us. Link 2: we dialed the remote.
  new PeerLink(remote, r1, { dialed: true });
  const first = await postal.link(a1);
  const routed = createActorId(`routed@${crypto.randomUUID()}`);
  first.attach(routed);
  new PeerLink(remote, r2);
  const kept = await postal.link(a2, { dialed: true });
  const expectedDialer = remote.id < postal.id ? remote.id : postal.id;
  assert(
    kept.dialer === expectedDialer,
    `kept dialer ${kept.dialer}, want ${expectedDialer}`,
  );
  assert(postal.links().length === 1, `links ${postal.links().length}`);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert(kept.routes().includes(routed), "route moved to the kept link");
  assert(PostalService.actors.has(routed), "route still registered");
  for (const link of postal.links()) link.close("done");
  PostalService.actors.clear();
});
