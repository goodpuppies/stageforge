/** A process with one topicPeer actor that joins topic "t" through the relay in Deno.args[0]. */
import { PostalService } from "../src/mod.ts";
import { testWebSocketCarrier } from "./topicCarrier.ts";

const postal = new PostalService();
postal.registerRemoteCarrier(testWebSocketCarrier());
postal.initSignalingClient(Deno.args[0], { reannounceMs: Number(Deno.args[1] ?? 15_000) });
const actor = await postal.add("./actors/topicPeer.ts", import.meta.url);
await postal.PostMessage({ target: actor, type: "JOIN", payload: "t" }, true);
console.log(`CHILD_ACTOR ${actor}`);
setInterval(() => {}, 1 << 30);
