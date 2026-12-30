// A device in a process of its own, for props.ts to kill: pairs with the link given, connects, says "up", stays.
import * as L from "../common/lib.ts";
import { realClient } from "./client.ts";
const p = await L.prodPair(process.argv[2]!, "killed", { label: "killed" });
if (!p.ok) throw new Error(L.describeError(p.error));
const c = await realClient(p.value, "killed");
if ((await c.until("connected", 20_000)) === undefined) throw new Error("never connected");
console.log("up");
setInterval(() => {}, 1000);
