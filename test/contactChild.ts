/**
 * Child hub for `contact.test.ts`: runs a PostalService with `testWebSocketCarrier` and two
 * actors: a public `liaison` (joins a topic) and a private `secret` (never joins any topic).
 */
import { PostalService } from "../src/lib/PostalService.ts";
import { testWebSocketCarrier } from "./topicCarrier.ts";

const [relayUrl, topic, role] = Deno.args;
const postal = new PostalService();
postal.registerRemoteCarrier(testWebSocketCarrier());
postal.initSignalingClient(relayUrl);

const liaison = await postal.add("./actors/contactPeer.ts", import.meta.url);
const privateActor = await postal.add("./actors/contactPeer.ts", import.meta.url);

await postal.PostMessage({ target: liaison, type: "SET_LABEL", payload: `${role}:liaison` }, true);
await postal.PostMessage({ target: privateActor, type: "SET_LABEL", payload: `${role}:private` }, true);
await postal.PostMessage({ target: liaison, type: "JOIN", payload: topic }, true);

console.log(JSON.stringify({ liaison, privateActor }));
await new Promise(() => {});
