// sessions/<id>/head.json changes only by compare-and-swap on its ETag.
// It points at a snapshot, sessions/<id>/<epoch>.br, only after the upload is complete, so a crash can never leave a half-written one in use.
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { BrowserContext, Page } from "playwright-core";
import { brotliCompressSync, brotliDecompressSync, constants } from "node:zlib";

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;
type Field = { path: string; value: string; checked: boolean };
export type Snapshot = { url: string; scrollY: number; storage: StorageState; sessionStorage: Record<string, Record<string, string>>; fields: Field[] };
type Status =
  | { kind: "idle" }
  | { kind: "running"; actionId: string; leaseUntil: number };
export type Head<R> = { epoch: number; status: Status; last: { actionId: string; result: R } | null };
export type Versioned<R> = { head: Head<R>; etag: string | null };

export class Conflict extends Error {}

export const s3 = new S3Client(process.env.S3_ENDPOINT ? { endpoint: process.env.S3_ENDPOINT, forcePathStyle: true } : {});
export const Bucket = process.env.BUCKET ?? "";
const headKey = (id: string) => `sessions/${id}/head.json`;
const snapKey = (id: string, epoch: number) => `sessions/${id}/${epoch}.br`;

export const readHead = async <R>(id: string): Promise<Versioned<R>> => {
  try {
    const r = await s3.send(new GetObjectCommand({ Bucket, Key: headKey(id) }));
    return { head: JSON.parse(await r.Body!.transformToString()) as Head<R>, etag: r.ETag! };
  } catch (e) {
    if ((e as Error).name === "NoSuchKey") return { head: { epoch: 0, status: { kind: "idle" }, last: null }, etag: null };
    throw e;
  }
};

export const swapHead = async <R>(id: string, from: string | null, head: Head<R>): Promise<Versioned<R>> => {
  try {
    const r = await s3.send(new PutObjectCommand({ Bucket, Key: headKey(id), Body: JSON.stringify(head), ...(from ? { IfMatch: from } : { IfNoneMatch: "*" }) }));
    return { head, etag: r.ETag! };
  } catch (e) {
    if (["PreconditionFailed", "ConditionalRequestConflict"].includes((e as Error).name)) throw new Conflict(`session ${id} moved on`);
    throw e;
  }
};

export const putSnapshot = async (id: string, epoch: number, s: Snapshot): Promise<number> => {
  const Body = brotliCompressSync(JSON.stringify(s), { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } });
  await s3.send(new PutObjectCommand({ Bucket, Key: snapKey(id, epoch), Body }));
  return Body.length;
};

export const getSnapshot = async (id: string, epoch: number): Promise<Snapshot> => {
  const r = await s3.send(new GetObjectCommand({ Bucket, Key: snapKey(id, epoch) }));
  return JSON.parse(brotliDecompressSync(await r.Body!.transformToByteArray()).toString()) as Snapshot;
};

export const capture = async (page: Page): Promise<Snapshot> => {
  const [storage, dom] = await Promise.all([
    page.context().storageState({ indexedDB: true, opfs: true }),
    page.evaluate(() => {
      const path = (el: Element): string => el.id ? `#${CSS.escape(el.id)}` : el.parentElement
        ? `${path(el.parentElement)} > :nth-child(${[...el.parentElement.children].indexOf(el) + 1})` : ":root";
      const inputs = [...document.querySelectorAll<HTMLInputElement>("input:not([type=file]),textarea,select")];
      // An empty tab or a failed navigation has no origin: reading its storage throws, and its URL cannot be opened again.
      const blank = location.origin === "null";
      return { url: blank ? "about:blank" : location.href, scrollY, origin: location.origin, session: blank ? {} : { ...sessionStorage } as Record<string, string>,
        fields: inputs.map((e) => ({ path: path(e), value: e.value, checked: e.checked ?? false })) };
    }),
  ]);
  return { url: dom.url, scrollY: dom.scrollY, storage, sessionStorage: { [dom.origin]: dom.session }, fields: dom.fields };
};

export const restore = async (context: BrowserContext, s: Snapshot): Promise<Page> => {
  await context.addInitScript((all: Snapshot["sessionStorage"]) => {
    if (window !== window.top || location.origin === "null" || sessionStorage.getItem("__restored")) return;
    Object.entries(all[location.origin] ?? {}).forEach(([k, v]) => sessionStorage.setItem(k, v));
    sessionStorage.setItem("__restored", "1");
  }, s.sessionStorage);
  const page = await context.newPage();
  await page.goto(s.url, { waitUntil: "load" });
  await page.evaluate(({ fields, scrollY }) => {
    fields.forEach((f) => {
      const el = document.querySelector<HTMLInputElement>(f.path);
      if (!el || (el.value === f.value && (el.checked ?? false) === f.checked)) return;
      el.value = f.value; if ("checked" in el) el.checked = f.checked;
      el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true }));
    });
    scrollTo(0, scrollY);
  }, s);
  return page;
};
