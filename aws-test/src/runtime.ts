// Lambda freezes the environment while the GET waits. node:http is used because fetch would drop that wait after 5 minutes.
import { request } from "node:http";
import { handler } from "./handler.ts";
import { startShop } from "./shop.ts";

const api = `http://${process.env.AWS_LAMBDA_RUNTIME_API}/2018-06-01/runtime`;
const call = (method: "GET" | "POST", path: string, body?: object) => new Promise<{ headers: NodeJS.Dict<string | string[]>; text: string }>((ok, fail) => {
  request(`${api}${path}`, { method }, async (res) => {
    try { const chunks: Buffer[] = []; for await (const c of res) chunks.push(c as Buffer); ok({ headers: res.headers, text: Buffer.concat(chunks).toString() }); } catch (e) { fail(e); }
  }).on("error", fail).end(body && JSON.stringify(body));
});

if (process.env.TEST_SHOP) await startShop();
for (;;) {
  const event = await call("GET", "/invocation/next"), id = String(event.headers["lambda-runtime-aws-request-id"]);
  try { await call("POST", `/invocation/${id}/response`, await handler(JSON.parse(event.text), Number(event.headers["lambda-runtime-deadline-ms"]))); }
  catch (e) { const x = e as Error; console.error(x); await call("POST", `/invocation/${id}/error`, { errorType: x.constructor.name, errorMessage: x.message.slice(0, 400) }); }
}
