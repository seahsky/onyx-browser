import chromium from "@sparticuz/chromium";
import { randomUUID } from "node:crypto";
import { chromium as pw, type Browser, type Page } from "playwright-core";
import { capture, Conflict, getSnapshot, putSnapshot, readHead, restore, swapHead } from "./session.ts";

export type Action = { do: "goto"; url: string } | { do: "click"; on: string } | { do: "fill"; on: string; text: string } | { do: "select"; on: string; text: string }
  | { do: "check"; on: string } | { do: "wait"; on: string } | { do: "scroll"; y: number } | { do: "probe" } | { do: "ip" };
export type Event = { sessionId: string; actionId: string; actions: Action[]; crashBeforeCommit?: boolean };
type Result = { out: unknown[]; error: string | null; url: string; observation: string };
export type Reply = { kind: "done"; replayed: boolean; environment: string; result: Result; resumedFrom: "memory" | "s3" | "new" | null; bytes: number; ms: Record<string, number> }
  | { kind: "interrupted"; environment: string };
type Live = { sessionId: string; epoch: number; browser: Browser; page: Page };

const environment = randomUUID();
let live: Live | null = null; // lasts only while Lambda keeps this environment

const parse = (raw: unknown): Event => {
  const e = raw as Partial<Event> | null;
  // The ids become S3 keys, so a slash or a dot in one must not reach another session.
  if (![e?.sessionId, e?.actionId].every((id) => typeof id === "string" && /^[\w-]{1,64}$/.test(id))) throw new TypeError("sessionId and actionId must be 1 to 64 letters, digits, _ or -");
  if (!Array.isArray(e!.actions)) throw new TypeError("actions must be a list");
  return e as Event;
};

const act = async (page: Page, a: Action): Promise<unknown> => {
  switch (a.do) {
    case "goto": await page.goto(a.url, { waitUntil: "load" }); return null;
    case "click": await page.click(a.on); return null;
    case "fill": await page.fill(a.on, a.text); return null;
    case "select": await page.selectOption(a.on, a.text); return null;
    case "check": await page.check(a.on); return null;
    case "wait": await page.waitForSelector(a.on); return null;
    case "scroll": await page.evaluate((y) => scrollTo(0, y), a.y); return null;
    case "probe": await page.waitForSelector("body[data-ready]"); return page.evaluate("probe()");
    case "ip": return (await (await fetch("https://checkip.amazonaws.com")).text()).trim();
    default: throw new TypeError(`unknown action ${JSON.stringify(a satisfies never)}`);
  }
};

export const handler = async (raw: unknown, deadline: number): Promise<Reply> => {
  const e = parse(raw), ms: Record<string, number> = {}, t0 = performance.now();
  const timed = async <T>(k: string, f: () => Promise<T>): Promise<T> => { const t = performance.now(); try { return await f(); } finally { ms[k] = Math.round(performance.now() - t); } };

  const seen = await timed("head", () => readHead<Result>(e.sessionId));
  if (seen.head.last?.actionId === e.actionId) return { kind: "done", replayed: true, environment, result: seen.head.last.result, resumedFrom: null, bytes: 0, ms };
  if (seen.head.status.kind === "running") {
    if (seen.head.status.leaseUntil > Date.now()) throw new Conflict("another invocation is running this session");
    // The earlier run may or may not have clicked. Only the agent can decide, so report it and do not click again.
    if (seen.head.status.actionId === e.actionId) {
      await swapHead(e.sessionId, seen.etag, { ...seen.head, status: { kind: "idle" } });
      return { kind: "interrupted", environment };
    }
  }
  // Lambda kills this run at the deadline, so a lease that ends after it can never overlap a live run.
  const mine = await timed("lease", () => swapHead(e.sessionId, seen.etag, { ...seen.head, status: { kind: "running", actionId: e.actionId, leaseUntil: deadline + 1_000 } }));

  try {
    const hot = live !== null && live.sessionId === e.sessionId && live.epoch === seen.head.epoch && live.browser.isConnected();
    if (!hot) {
      await live?.browser.close();
      live = null;
      const args = [...chromium.args, ...(process.env.CHROME_ARGS?.split(" ") ?? [])];
      const browser = await timed("launch", () => pw.launch({ executablePath: process.env.CHROME_PATH!, args, headless: true, ...(process.env.PROXY ? { proxy: { server: process.env.PROXY, bypass: "localhost" } } : {}) }));
      const snap = seen.head.epoch > 0 ? await timed("download", () => getSnapshot(e.sessionId, seen.head.epoch)) : null;
      const page = await timed("restore", async () => {
        const context = await browser.newContext(snap ? { storageState: snap.storage } : {});
        context.setDefaultTimeout(10_000);
        return snap ? restore(context, snap) : context.newPage();
      });
      live = { sessionId: e.sessionId, epoch: seen.head.epoch, browser, page };
    }
    const { page, browser } = live!, out: unknown[] = [];
    // A failed action can still have changed the page, so the step is saved and the agent sees the error next to the page.
    const error = await timed("act", async () => {
      try { for (const a of e.actions) out.push(await act(page, a)); return null; } catch (x) { return (x as Error).message.split("\n")[0]!; }
    });
    const observation = await timed("observe", () => page.locator("body").ariaSnapshot());
    if (e.crashBeforeCommit) process.exit(1);

    const epoch = seen.head.epoch + 1, result: Result = { out, error, url: page.url(), observation };
    const snap = await timed("capture", () => capture(page));
    const bytes = await timed("upload", () => putSnapshot(e.sessionId, epoch, snap));
    await timed("commit", () => swapHead(e.sessionId, mine.etag, { epoch, status: { kind: "idle" }, last: { actionId: e.actionId, result } }));
    live = { sessionId: e.sessionId, epoch, browser, page };
    return { kind: "done", replayed: false, environment, result, resumedFrom: hot ? "memory" : seen.head.epoch > 0 ? "s3" : "new", bytes, ms: { ...ms, total: Math.round(performance.now() - t0) } };
  } catch (x) {
    // This run is over, but it may have clicked. Ending the lease now lets the agent hear "interrupted" at once instead of after the deadline.
    await live?.browser.close().catch(() => null);
    live = null;
    await swapHead(e.sessionId, mine.etag, { ...seen.head, status: { kind: "running", actionId: e.actionId, leaseUntil: 0 } });
    throw x;
  }
};
