import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { Library } from "./library.ts";
import { Outputs } from "./outputs.ts";
import { chunks, toHtml } from "./telegram.ts";
import { momentTimes, speechParts, Toolkit } from "./toolkit.ts";

/** A stand-in for ai-toolkit, media and storage, on real HTTP. */
let calls: { path: string; key: string | null; body: any }[] = [];
let quota = false, sendDown = 0, clipStatus = 200, ttsFail = "", ttsN = 0, polls = 0, convertStatus = 200, down = 0;
const storage = Bun.serve({ port: 0, fetch: (r) => { calls.push({ path: "STORAGE", key: r.headers.get("x-api-key"), body: null }); return new Response("%PDF-fake"); } });
const server = Bun.serve({
  port: 0,
  async fetch(r) {
    const u = new URL(r.url), body: any = r.method === "POST" ? await r.json() : null;
    calls.push({ path: `${r.method} ${u.pathname}`, key: r.headers.get("x-api-key"), body });
    if (u.pathname === "/promptic") return Response.json({ uid: "t1", task_status: "processing" }, { status: 201 });
    if (u.pathname === "/promptic/t1") {
      if (down-- > 0) return Response.json({}, { status: 503 });
      if (quota) return Response.json({ task_status: "error", error: "insufficient_quota" });
      return Response.json(++polls < 2 ? { task_status: "processing" } : { task_status: "completed", result: "# خلاصه\n- نکته (0:10 – 0:28)", usage_amount: 2 });
    }
    if (u.pathname === "/artifacts") return Response.json({ uid: "a1" });
    if (u.pathname === "/convert") return Response.json(convertStatus === 200 ? { storage_uri: "media:m1" } : { error_code: "boom" }, { status: convertStatus });
    if (u.pathname === "/f/m1") return Response.redirect(storage.url.href, 307);
    if (u.pathname === "/subtitle-exports") return Response.json({ content: "1\n00:00", usage_amount: 0 });
    if (u.pathname === "/text-to-speech") return Response.json({ uid: body.text.includes(ttsFail || "\0") ? "bad" : `v${++ttsN}` });
    if (u.pathname === "/text-to-speech/bad/result") return Response.json({ status: "error" });
    if (u.pathname.endsWith("/result")) return Response.json({ status: "completed", audio_base64: btoa("mp3;") });
    if (u.pathname.startsWith("/text-to-speech/")) return Response.json({ usage_amount: 1 });
    if (u.pathname === "/highlight-clips" && clipStatus !== 200) return Response.json({ error_code: "rate_limited" }, { status: clipStatus });
    if (u.pathname === "/highlight-clips") return Response.json({ url: storage.url.href, usage_amount: 5 });
    return Response.json({ error_code: "nope" }, { status: 404 });
  },
});
afterAll(() => { server.stop(true); storage.stop(true); });

const base = server.url.href.replace(/\/$/, "");
const src = (id: string, kind = "recording") => ({ id, title: `فایل ${id}`, kind, date: "2026-12-24", state: "text_ready" });
const lib: Library = {
  list: async () => [], search: async () => [], history: async () => [],
  read: async (id) => (id === "s1" || id === "d1" ? { source: src(id), text: "متن جلسه", total: 8 } : null),
  find: async (id) => (id === "s1" || id === "d1" ? src(id) : null),
  task: async (id) => (id === "s1" ? { type: "transcribe", uid: "job1" } : undefined),
};
let sent: string[] = [], dir = "";
const out = {
  text: async (t: string) => { if (sendDown-- > 0) throw new Error("telegram down"); sent.push(`text:${t}`); },
  file: async (b: Uint8Array, name: string, kind: string) => { sent.push(`${kind}:${name}:${new TextDecoder().decode(b)}`); },
  confirm: async (_q: string, id: string) => { sent.push(`confirm:${id}`); },
};
const make = async (d = dir) => { const o = new Outputs(d, "u", "t", lib, new Toolkit(base, base, "user-key"), out, 1); await o.open(); o.turn = { trace: "tr", lastAnswer: "پاسخ قبلی", replyTo: 7 }; return o; };
const count = (p: string) => calls.filter((c) => c.path === p).length;
beforeEach(async () => { calls = []; sent = []; quota = false; sendDown = 0; clipStatus = 200; ttsFail = ""; ttsN = 0; polls = 0; convertStatus = 200; down = 0; dir = await mkdtemp(`${tmpdir()}/mirza-`); });

test("a written output is made once, delivered, then reused for another format without a new charge", async () => {
  const o = await make();
  expect(await o.request({ source: "s1", kind: "summary" })).toMatchObject({ id: "o1" });
  expect(await o.request({ source: "s1", kind: "summary" })).toEqual({ id: "o1", status: "already being made" });
  await o.idle();
  expect(sent[0]).toContain("نکته");
  await o.request({ source: "s1", kind: "summary", format: "pdf" });
  await o.idle();
  expect(sent[1]).toBe("document:خلاصه - فایل s1.pdf:%PDF-fake");
  expect(count("POST /promptic")).toBe(1);
  expect(calls.find((c) => c.path === "POST /promptic")!.body.meta_data.timed_source_uid).toBe("job1");
  expect(o.news().text).toContain("o1 summary");
  await o.told(["o1", "o2"]);
  expect(o.news().text).toBe("");
  expect((await o.read("o1"))!.text).toContain("نکته");
  await o.request({ source: "s1", kind: "summary", again: true });
  await o.idle();
  expect(count("POST /promptic")).toBe(2);
}, 20_000);

test("the user's key reaches our services but not the storage address", async () => {
  const o = await make();
  await o.request({ source: "last_answer", kind: "as_is", format: "docx", title: "دعوت" });
  await o.idle();
  expect(calls.find((c) => c.path === "POST /artifacts")!.body.content).toBe("پاسخ قبلی");
  expect(calls.filter((c) => c.path !== "STORAGE").every((c) => c.key === "user-key")).toBe(true);
  expect(calls.find((c) => c.path === "STORAGE")!.key).toBeNull();
});

test("text the agent wrote can go to an engine", async () => {
  const o = await make();
  await o.request({ text: "درس من", kind: "quiz" });
  await o.idle();
  expect(calls.find((c) => c.path === "POST /promptic")!.body.input_variables.content).toBe("درس من");
  expect(sent).toHaveLength(1);
}, 10_000);

test("impossible requests are refused before any engine call", async () => {
  const o = await make();
  expect(o.request({ source: "d1", kind: "subtitles" })).rejects.toThrow("no sound");
  expect(o.request({ source: "zz", kind: "summary" })).rejects.toThrow("no file");
  expect(o.request({ kind: "summary" })).rejects.toThrow("source id");
  await o.idle();
  expect(calls).toEqual([]);
});

test("heavy work waits for the button; no means nothing is made", async () => {
  const o = await make();
  await o.request({ source: "s1", kind: "highlight_clip" });
  await o.idle();
  expect(sent).toEqual(["confirm:o1"]);
  expect(calls).toEqual([]);
  await o.answer("o1", true);
  await o.answer("o1", true);
  await o.idle();
  expect(count("POST /highlight-clips")).toBe(1);
  expect(calls.find((c) => c.path === "POST /highlight-clips")!.body.moments).toEqual([{ start: 10, end: 28 }]);
  expect(sent[1]).toStartWith("video:");
  await o.request({ source: "s1", kind: "subtitled_video" });
  await o.answer("o2", false);
  await o.idle();
  expect(count("POST /subtitle-videos")).toBe(0);
  expect(o.news().text).toContain("declined");
}, 20_000);

test("failures reach the user with the reason", async () => {
  quota = true;
  const o = await make();
  await o.request({ source: "s1", kind: "notes" });
  await o.idle();
  expect(sent[0]).toContain("سکه");
  convertStatus = 502;
  await o.request({ source: "s1", kind: "as_is", format: "pdf" });
  await o.idle();
  expect(sent[1]).toContain("ساخته نشد");
  expect(o.news().text).toContain("insufficient_quota");
}, 20_000);

test("a short engine outage does not lose the job", async () => {
  down = 2;
  const o = await make();
  await o.request({ source: "s1", kind: "summary" });
  await o.idle();
  expect(sent[0]).toContain("نکته");
}, 20_000);

test("after a restart a submitted job is finished, not paid twice; an unsure paid one is reported", async () => {
  const job = (id: string, x: object) => ({ id, at: new Date().toISOString(), key: id, textKey: id, trace: "t", kind: "summary", format: "chat", source: "s1", title: "ف", name: "ف", told: false, state: "working", ...x });
  await Bun.write(`${dir}/u.jobs.json`, JSON.stringify([job("o1", { submitted: true, engineTask: "t1" }), job("o2", { submitted: true }), job("o3", { kind: "voice" }), job("o4", { state: "queued", kind: "subtitles", task: { type: "transcribe", uid: "job1" } }), job("o5", { state: "done" })]));
  const o = await make();
  await o.idle();
  expect(count("POST /promptic")).toBe(0);
  expect(sent.filter((s) => s.includes("قطع شد"))).toHaveLength(2);
  expect(sent.some((s) => s.includes("نکته"))).toBe(true);
  expect(sent.some((s) => s.startsWith("document:"))).toBe(true);
  expect(sent).toHaveLength(4);
}, 20_000);

test("a paid text whose delivery failed is sent again without a new charge, and the failure is not forgotten", async () => {
  sendDown = 6; // three tries of the result, three of the failure message
  const o = await make();
  await o.request({ source: "s1", kind: "summary" });
  await o.idle();
  expect(sent).toEqual([]);
  expect(o.news().text).toContain("send_failed");
  expect(o.news().text).toContain("send_failed"); // still there if the turn failed
  sendDown = 0;
  await o.request({ source: "s1", kind: "summary" });
  await o.idle();
  expect(sent[0]).toContain("نکته");
  expect(count("POST /promptic")).toBe(1);
}, 20_000);

test("outputs asked for at the same moment stay apart, and twins are made once", async () => {
  const o = await make();
  const r: any[] = await Promise.all([o.request({ text: "الف", kind: "as_is" }), o.request({ text: "ب", kind: "as_is" }), o.request({ source: "s1", kind: "summary" }), o.request({ source: "s1", kind: "summary" })]);
  await o.idle();
  expect(r.map((x) => x.id)).toEqual(["o1", "o2", "o3", "o3"]);
  expect(sent.filter((s) => s.endsWith("\nالف") || s.endsWith("\nب"))).toHaveLength(2);
  expect(count("POST /promptic")).toBe(1);
}, 20_000);

test("a failed clip keeps its paid highlights", async () => {
  clipStatus = 429;
  const o = await make();
  await o.request({ source: "s1", kind: "highlight_clip" });
  await o.answer("o1", true);
  await o.idle();
  expect(sent.at(-1)).toContain("این ساعت");
  clipStatus = 200;
  await o.request({ source: "s1", kind: "highlight_clip" });
  await o.answer("o2", true);
  await o.idle();
  expect(sent.at(-1)).toStartWith("video:");
  expect(count("POST /promptic")).toBe(1);
}, 20_000);

test("asking again for a voice pays only for the missing parts", async () => {
  const text = `${"الف ".repeat(350)}\n${"ب ".repeat(700)}خراب`;
  ttsFail = "خراب";
  const o = await make();
  await o.request({ text, kind: "voice" });
  await o.idle();
  expect(sent.at(-1)).toContain("ساخته نشد");
  const before = count("POST /text-to-speech");
  ttsFail = "";
  await o.request({ text, kind: "voice" });
  await o.idle();
  expect(sent.at(-1)).toContain("mp3;mp3;");
  expect(count("POST /text-to-speech") - before).toBe(1);
}, 20_000);

test("a finished file caught by a restart is sent, not made again", async () => {
  await Bun.write(`${dir}/u.out/o1.bin`, "VIDEO");
  await Bun.write(`${dir}/u.jobs.json`, JSON.stringify([{ id: "o1", at: new Date().toISOString(), key: "k", textKey: "k", trace: "t", kind: "subtitled_video", format: "markdown", source: "s1", title: "ف", name: "ف", told: false, state: "sending" }]));
  const o = await make();
  await o.idle();
  expect(sent).toEqual(["video:ف.mp4:VIDEO"]);
  expect(calls).toEqual([]);
});

test("long text is split without losing words, and markup is escaped", () => {
  const text = `${"کلمه ".repeat(900)}\nدوم`;
  expect(chunks(text, 1_000).every((c) => c.length <= 1_000)).toBe(true);
  expect(chunks(text, 1_000).join(" ").split(/\s+/).filter(Boolean)).toHaveLength(901);
  expect(speechParts(text, 1_000).join(" ").split(/\s+/).filter(Boolean)).toHaveLength(901);
  expect(toHtml("# a < b\n- **x**")).toBe("<b>a &lt; b</b>\n• <b>x</b>");
  expect(momentTimes("- الف (1:02:03)\nبی‌زمان")).toEqual([{ start: 3723, end: null }]);
});
