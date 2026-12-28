// The shop keeps its own state in S3 or in the cookie, because each Lambda environment runs its own copy of it.
import { PutObjectCommand } from "@aws-sdk/client-s3";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { Bucket, s3 } from "./session.ts";

const page = `<!doctype html><title>Shop</title><body style="height:4000px">
<h1 id="who"></h1><p>wizard step: <b id="step">1</b></p>
<button id="next">Next step</button><button id="save">Save draft</button><button id="order">Place order</button>
<input id="name" placeholder="name"><textarea id="note"></textarea>
<select id="ship"><option>slow</option><option>fast</option></select><input type="checkbox" id="gift">
<pre id="out"></pre>
<script>
let step = 1;
const $ = (id) => document.getElementById(id);
const idb = () => new Promise((ok, no) => { const r = indexedDB.open("shop", 1);
  r.onupgradeneeded = () => r.result.createObjectStore("drafts"); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
const read = async () => { const db = await idb(); return new Promise((ok) => { const r = db.transaction("drafts").objectStore("drafts").get("d1"); r.onsuccess = () => ok(r.result ?? null); }); };
$("next").onclick = () => { step++; $("step").textContent = step; };
$("save").onclick = async () => { localStorage.cart = "3 items"; sessionStorage.tab = "checkout"; document.cookie = "js_pref=dark; path=/";
  const db = await idb(); const t = db.transaction("drafts", "readwrite"); t.objectStore("drafts").put({ text: "idb draft" }, "d1");
  await new Promise((ok) => (t.oncomplete = ok));
  const root = await navigator.storage.getDirectory(); const f = await root.getFileHandle("a.txt", { create: true }); const w = await f.createWritable(); await w.write("opfs file"); await w.close();
  $("out").textContent = "saved"; };
$("order").onclick = async () => { const r = await fetch("/order", { method: "POST" }); $("out").textContent = await r.text(); };
window.probe = async () => { let opfs = null; try { opfs = await (await (await (await navigator.storage.getDirectory()).getFileHandle("a.txt")).getFile()).text(); } catch {}
  return { httpOnlyLogin: $("who").textContent === "Hello agent", jsCookie: document.cookie.includes("js_pref=dark"), localStorage: localStorage.cart === "3 items",
    sessionStorage: sessionStorage.tab === "checkout", indexedDB: (await read())?.text === "idb draft", opfs: opfs === "opfs file",
    formText: $("name").value === "Ada" && $("note").value === "half written", formSelect: $("ship").value === "fast", formCheckbox: $("gift").checked,
    scroll: Math.abs(scrollY - 1500) < 2, jsHeap: step === 3 }; };
fetch("/me").then((r) => r.text()).then((t) => { $("who").textContent = t; document.body.dataset.ready = "1"; });
</script>`;

export const startShop = () => new Promise<void>((ready) => createServer(async (req, res) => {
  const signedIn = /sid=agent-/.test(req.headers.cookie ?? "");
  if (req.url === "/login") { res.writeHead(302, { location: "/shop", "set-cookie": `sid=agent-${randomUUID()}; HttpOnly; Path=/; SameSite=Lax` }).end(); return; }
  if (req.url === "/me") { res.end(signedIn ? "Hello agent" : "Signed out"); return; }
  if (req.url === "/order") { await s3.send(new PutObjectCommand({ Bucket, Key: `orders/${randomUUID()}`, Body: "" })); res.end("ordered"); return; }
  res.setHeader("content-type", "text/html"); res.end(page);
}).listen(8080, "127.0.0.1", ready));
