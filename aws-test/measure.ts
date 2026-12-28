// Answers what a local run cannot. The same commands run on AWS and against local.sh.
// node measure.ts state                               what a new environment keeps, and order safety
// node measure.ts cold <runs> <url>                   cold start and resume from S3
// node measure.ts reuse <sessions> <steps> <gap s>    how often a step finds its own browser still in memory
import { GetFunctionConfigurationCommand, InvokeCommand, LambdaClient, UpdateFunctionConfigurationCommand, waitUntilFunctionUpdatedV2 } from "@aws-sdk/client-lambda";
import { paginateListObjectsV2, S3Client } from "@aws-sdk/client-s3";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { Action, Event, Reply } from "./src/handler.ts";

const need = (name: string): string => { const v = process.env[name]; if (!v) throw new Error(`set ${name}`); return v; };
const local = process.env.LOCAL_PORTS?.split(",");
const FunctionName = local ? "function" : need("FUNCTION"), Bucket = need("BUCKET");
// No SDK retries: a hidden second send would spoil both the timing and the safety test.
const clients = (local ?? [null]).map((port) => new LambdaClient({ maxAttempts: 1, ...(port ? { endpoint: `http://127.0.0.1:${port}` } : {}) }));
const s3 = new S3Client(process.env.S3_ENDPOINT ? { endpoint: process.env.S3_ENDPOINT, forcePathStyle: true } : {});

type Sent = { reply: Reply | null; error: string | null; wall: number; init: number | null; billed: number | null; memoryMb: number | null };
const send = async (e: Omit<Event, "actionId"> & { actionId?: string }, via = 0): Promise<Sent> => {
  const t = performance.now(), r = await clients[via % clients.length]!.send(new InvokeCommand({ FunctionName, LogType: "Tail", Payload: JSON.stringify({ actionId: randomUUID(), ...e }) }));
  const body = JSON.parse(r.Payload!.transformToString()) as Reply | { errorType: string; errorMessage: string }, log = Buffer.from(r.LogResult ?? "", "base64").toString();
  const report = (label: string) => { const m = new RegExp(`${label}: ([\\d.]+)`).exec(log); return m ? Number(m[1]) : null; };
  const failed = "errorType" in body;
  return { reply: failed ? null : body, error: failed ? `${body.errorType}: ${body.errorMessage}` : null, wall: performance.now() - t, init: report("Init Duration"), billed: report("Billed Duration"), memoryMb: report("Max Memory Used") };
};
const done = (s: Sent) => { if (s.reply?.kind !== "done" || s.reply.result.error) throw new Error(JSON.stringify(s)); return { ...s, reply: s.reply }; };

const forceNewEnvironment = async () => {
  if (local) { for (const port of local) execFileSync("bash", ["local.sh", "restart", port], { stdio: ["ignore", "ignore", "inherit"] }); return; }
  const { Environment } = await clients[0]!.send(new GetFunctionConfigurationCommand({ FunctionName }));
  await clients[0]!.send(new UpdateFunctionConfigurationCommand({ FunctionName, Environment: { Variables: { ...Environment?.Variables, FRESH: randomUUID() } } }));
  await waitUntilFunctionUpdatedV2({ client: clients[0]!, maxWaitTime: 120 }, { FunctionName });
};
const orders = async () => { let n = 0; for await (const p of paginateListObjectsV2({ client: s3 }, { Bucket, Prefix: "orders/" })) n += p.KeyCount ?? 0; return n; };
const sleep = (s: number) => new Promise((r) => setTimeout(r, s * 1000));
const median = (x: number[]) => [...x].sort((a, b) => a - b)[Math.floor(x.length / 2)]!;
const stat = (x: (number | null)[]) => { const v = x.filter((n) => n !== null); return v.length ? `median ${Math.round(median(v))} (${Math.round(Math.min(...v))} to ${Math.round(Math.max(...v))}), n=${v.length}` : "not reported"; };

const login: Action[] = [{ do: "goto", url: "http://localhost:8080/login" }];
const order: Action[] = [{ do: "click", on: "#order" }, { do: "wait", on: "#out:text('ordered')" }];
const dirty: Action[] = [{ do: "click", on: "#save" }, { do: "wait", on: "#out:text('saved')" }, { do: "click", on: "#next" }, { do: "click", on: "#next" }, { do: "fill", on: "#name", text: "Ada" },
  { do: "fill", on: "#note", text: "half written" }, { do: "select", on: "#ship", text: "fast" }, { do: "check", on: "#gift" }, { do: "scroll", y: 1500 }];

const state = async () => {
  const kept = (s: ReturnType<typeof done>) => `${s.reply.resumedFrom}: ${Object.entries(s.reply.result.out[0] as Record<string, boolean>).map(([k, v]) => `${v ? "kept" : "LOST"} ${k}`).join(", ")}`;
  const sessionId = randomUUID(); done(await send({ sessionId, actions: login })); done(await send({ sessionId, actions: dirty }));
  console.log("same environment |", kept(done(await send({ sessionId, actions: [{ do: "probe" }] })))); await forceNewEnvironment();
  console.log("new environment  |", kept(done(await send({ sessionId, actions: [{ do: "probe" }] }))));

  const web = await send({ sessionId: randomUUID(), actions: [{ do: "goto", url: "https://nodejs.org/en" }] });
  console.log("public https page |", web.error ?? (web.reply?.kind === "done" ? web.reply.result.error ?? `${web.reply.result.observation.length} characters of page text` : "interrupted"));
  await forceNewEnvironment(); // so that both sends start from nothing and overlap
  const n0 = await orders(), twice = { sessionId, actionId: randomUUID(), actions: order };
  const both = await Promise.all([send(twice, 0), send(twice, 1)]);
  console.log("same step twice at once |", both.map((s) => s.error ?? (done(s).reply.replayed ? "replayed" : "ran")).join(" / "), "| orders", await orders() - n0);
  const again = done(await send(twice)); console.log("same step retried later | replayed", again.reply.replayed, "| orders", await orders() - n0);
  const n1 = await orders(), crash = { sessionId, actionId: randomUUID(), actions: order }, dead = await send({ ...crash, crashBeforeCommit: true }).catch((e: Error) => ({ error: e.message, reply: null }));
  if (local) await forceNewEnvironment();
  const t = Date.now(); let retry = await send(crash);
  while (retry.error?.startsWith("Conflict")) { await sleep(2); retry = await send(crash); }
  console.log("crash before save |", dead.error?.slice(0, 80), "| retry", retry.reply?.kind ?? retry.error, `after ${Math.round((Date.now() - t) / 1000)} s | orders`, await orders() - n1);
  const next = done(await send({ sessionId, actions: [{ do: "probe" }] })); console.log("next step | login kept", (next.reply.result.out[0] as { httpOnlyLogin: boolean }).httpOnlyLogin);
};

const cold = async (runs: number, url: string) => {
  const sessionId = randomUUID(), rows: { c: ReturnType<typeof done>; h: ReturnType<typeof done> }[] = []; done(await send({ sessionId, actions: [{ do: "goto", url }] }));
  for (let i = 0; i < runs; i++) {
    await forceNewEnvironment(); const c = done(await send({ sessionId, actions: [{ do: "scroll", y: 400 + i }] })), h = done(await send({ sessionId, actions: [{ do: "scroll", y: 100 + i }] }));
    if (c.reply.resumedFrom !== "s3") throw new Error(`expected a resume from S3, got ${c.reply.resumedFrom}`); rows.push({ c, h });
  }
  console.log(`== ${url}, ${runs} cold resumes, all figures in ms`);
  for (const [label, all] of [["from S3, new environment", rows.map((r) => r.c)], ["next step", rows.map((r) => r.h)]] as const) {
    console.log(`${label} (${[...new Set(all.map((s) => s.reply.resumedFrom))]}) | handler ${stat(all.map((s) => s.reply.ms.total!))} | init ${stat(all.map((s) => s.init))} | billed ${stat(all.map((s) => s.billed))} | caller waits ${stat(all.map((s) => s.wall))} | peak MB ${stat(all.map((s) => s.memoryMb))}`);
    console.log("  parts, median/slowest:", ["head", "lease", "launch", "download", "restore", "act", "observe", "capture", "upload", "commit"].map((k) => { const v = all.map((s) => s.reply.ms[k] ?? 0); return `${k} ${median(v)}/${Math.max(...v)}`; }).join(", "));
  }
};

const reuse = async (sessions: number, steps: number, gap: number) => {
  const all = await Promise.all(Array.from({ length: sessions }, async (_, n) => {
    const sessionId = randomUUID(), out: ReturnType<typeof done>["reply"][] = []; done(await send({ sessionId, actions: login }, n));
    for (let i = 0; i < steps; i++) { await sleep(gap); out.push(done(await send({ sessionId, actions: [{ do: "scroll", y: 10 * i }, ...(local ? [] : [{ do: "ip" } as const])] }, n)).reply); } return out;
  }));
  const flat = all.flat(), hits = flat.filter((r) => r.resumedFrom === "memory").length, share = hits / flat.length;
  // The first step of a task always starts a browser, so only the later ones can save the resume time.
  const taskSteps = 20, workS = 2, resumeS = 3, billedS = taskSteps * workS + resumeS + (taskSteps - 1) * resumeS * (1 - share);
  console.log(`${sessions} sessions, ${steps} steps each, ${gap} s apart | from memory ${hits} of ${flat.length} | environments ${new Set(flat.map((r) => r.environment)).size} | outgoing addresses ${local ? "not checked" : new Set(flat.map((r) => r.result.out[1])).size}`);
  console.log(`  at this share, a ${taskSteps}-step task bills about ${Math.round(billedS)} s, so ${Math.floor(400_000 / (2 * billedS))} tasks a month are free (${workS} s work, ${resumeS} s resume, 2 GB)`);
};

const [cmd, a, b, c] = process.argv.slice(2);
if (cmd === "state") await state(); else if (cmd === "cold") await cold(Number(a), b!); else if (cmd === "reuse") await reuse(Number(a), Number(b), Number(c));
else throw new Error("state | cold <runs> <url> | reuse <sessions> <steps> <gap seconds>");
