import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { Library } from "./library.ts";
import { Outputs } from "./outputs.ts";
import { BotError } from "./bot.ts";
import { momentTimes, speechParts, Toolkit } from "./toolkit.ts";

/** A stand-in for the bot's routes to the engines, on real HTTP. */
let calls: { path: string; key: string | null; body: any }[] = [];
let quota = false, sendDown = 0, clipStatus = 200, ttsFail = "", ttsN = 0, polls = 0, convertStatus = 200, down = 0;
const server = Bun.serve({
  port: 0,
  async fetch(r) {
    const u = new URL(r.url), body: any = r.method === "POST" ? await r.json() : null;
    if (u.pathname === "/file") return r.headers.get("x-file-ref") === "ref1" ? new Response("%PDF-fake") : new Response(null, { status: 404 });
    u.pathname = u.pathname.replace(/^\/engine/, "");
    calls.push({ path: `${r.method} ${u.pathname}`, key: r.headers.get("authorization"), body });
    if (u.pathname === "/promptic") return Response.json({ uid: "t1", task_status: "processing" }, { status: 201 });
    if (u.pathname === "/promptic/t1") {
      if (down-- > 0) return Response.json({}, { status: 503 });
      if (quota) return Response.json({ task_status: "error", error: "insufficient_quota" });
      return Response.json(++polls < 2 ? { task_status: "processing" } : { task_status: "completed", result: "# خلاصه\n- نکته (0:10 – 0:28)", usage_amount: 2 });
    }
    if (u.pathname === "/artifacts") return Response.json({ uid: "a1" });
    if (u.pathname === "/convert") return Response.json(convertStatus === 200 ? { file: "ref1" } : { error_code: "boom" }, { status: convertStatus });
    if (u.pathname === "/subtitle-exports") return Response.json({ content: "1\n00:00", usage_amount: 0 });
    if (u.pathname === "/text-to-speech") return Response.json({ uid: body.text.includes(ttsFail || "\0") ? "bad" : `v${++ttsN}` });
    if (u.pathname === "/text-to-speech/bad/result") return Response.json({ status: "error" });
    if (u.pathname.endsWith("/result")) return Response.json({ status: "completed", audio_base64: btoa("mp3;") });
    if (u.pathname.startsWith("/text-to-speech/")) return Response.json({ usage_amount: 1 });
    if (u.pathname === "/highlight-clips" && clipStatus !== 200) return Response.json({ error_code: "rate_limited" }, { status: clipStatus });
    if (u.pathname === "/highlight-clips") return Response.json({ file: "ref1", usage_amount: 5 });
    return Response.json({ error_code: "nope" }, { status: 404 });
  },
});
afterAll(() => { server.stop(true); });

const base = server.url.href.replace(/\/$/, "");
const src = (id: string, kind = "recording") => ({ id, title: `فایل ${id}`, kind, date: "2026-12-24", state: "text_ready" });
const lib: Library = {
  list: async () => [], search: async () => [], history: async () => [], file: async (id) => id, byTask: async () => undefined, moments: async () => [], refresh: () => {},
  read: async (id) => (id === "s1" || id === "d1" ? { source: src(id), text: "متن جلسه", total: 8 } : null),
  find: async (id) => (id === "s1" || id === "d1" ? src(id) : null),
  task: async (id) => (id === "s1" ? { type: "transcribe", uid: "job1" } : undefined),
};
let botAway = 0;
let sent: string[] = [], dir = "";
const out = {
  text: async (t: string) => { if (botAway-- > 0) throw new BotError(0); if (sendDown-- > 0) throw new Error("telegram down"); sent.push(`text:${t}`); return "901"; },
  file: async (b: Uint8Array, name: string, kind: string) => { if (sendDown-- > 0) throw new Error("telegram down"); sent.push(`${kind}:${name}:${new TextDecoder().decode(b)}`); return "902"; },
  confirm: async (_q: string, id: string) => { sent.push(`confirm:${id}`); return "903"; },
};
const make = async (d = dir) => { const o = new Outputs(d, "u", "t", lib, new Toolkit(base, () => ({ authorization: "Bearer grant" })), out, 1); await o.open(); o.turn = { trace: "tr", lastAnswer: "پاسخ قبلی", replyTo: "7" }; return o; };
const count = (p: string) => calls.filter((c) => c.path === p).length;
beforeEach(async () => { botAway = 0; calls = []; sent = []; quota = false; sendDown = 0; clipStatus = 200; ttsFail = ""; ttsN = 0; polls = 0; convertStatus = 200; down = 0; dir = await mkdtemp(`${tmpdir()}/mirza-`); });

test("a written output is made once, delivered, then reused for another format without a new charge", async () => {
  const o = await make();
  expect(await o.request({ source: "s1", kind: "summary" })).toMatchObject({ id: "o1" });
  expect(await o.request({ source: "s1", kind: "summary" })).toEqual({ id: "o1", status: "already being made" });
  await o.idle();
  expect(sent[0]).toContain("نکته");
  await o.request({ source: "s1", kind: "summary", format: "pdf" });
  await o.idle();
  expect(sent[1]).toBe("document:خلاصه - فایل s1.pdf:%PDF-fake");
  await o.request({ source: "s1", kind: "summary", title: "نام نو" }); // only another name: the same format, no new charge
  await o.idle();
  expect(sent[2]).toBe("document:خلاصه - نام نو.pdf:%PDF-fake");
  expect(count("POST /promptic")).toBe(1);
  expect(calls.find((c) => c.path === "POST /promptic")!.body.meta_data.timed_source_uid).toBe("job1");
  expect(o.news().text).toContain("o1 summary");
  await o.told(["o1", "o2", "o3"]);
  expect(o.news().text).toBe("");
  expect((await o.read("o1"))!.text).toContain("نکته");
  await o.request({ source: "s1", kind: "summary", again: true });
  await o.idle();
  expect(count("POST /promptic")).toBe(2);
}, 20_000);

test("engines are called with the grant, and the bot is told what the result is", async () => {
  const o = await make();
  await o.request({ source: "last_answer", kind: "as_is", format: "docx", title: "دعوت" });
  await o.idle();
  expect(calls.find((c) => c.path === "POST /artifacts")!.body.content).toBe("پاسخ قبلی");
  expect(calls.every((c) => c.key === "Bearer grant")).toBe(true);
  expect(o.sent("902")).toBe(true);
  o.turn.text = "متن بلندی که کاربر چسباند";
  await o.request({ source: "this_message", kind: "summary" });
  await o.idle();
  expect(calls.find((c) => c.path === "POST /promptic")!.body.input_variables.content).toBe("متن بلندی که کاربر چسباند");
}, 20_000);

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

test("asked again from the other place, the output and its buttons go there", async () => {
  const to: string[] = [], app = `app${"a".repeat(32)}`;
  const o = new Outputs(dir, "u", "t", lib, new Toolkit(base, () => ({ authorization: "Bearer grant" })), {
    text: async (_t, r) => { to.push(`text>${r}`); return "1"; }, file: async (_b, _n, _k, _c, r) => { to.push(`file>${r}`); return "2"; }, confirm: async (_q, id, r) => { to.push(`${id}>${r}`); return "3"; },
  }, 1);
  await o.open();
  o.turn = { trace: "tr", lastAnswer: "", replyTo: "7" };
  await o.request({ source: "s1", kind: "highlight_clip" });
  o.turn = { trace: "tr2", lastAnswer: "", replyTo: app };
  await o.request({ source: "s1", kind: "highlight_clip" });
  await o.request({ source: "s1", kind: "highlight_clip" }); // the same place: not asked twice
  expect(to).toEqual(["o1>7", `o1>${app}`]);
  const said = await o.answer("o1", true);
  expect(await o.answer("o1", false)).toBe(said); // the first answer got lost: the same outcome, nothing done twice
  await o.idle();
  expect(to.slice(2)).toEqual([`file>${app}`]);
  expect(count("POST /highlight-clips")).toBe(1);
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
  expect(sent.filter((s) => s === "text:الف" || s === "text:ب")).toHaveLength(2);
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

test("long text is split for speech without losing words", () => {
  const text = `${"کلمه ".repeat(900)}\nدوم`;
  expect(speechParts(text, 1_000).join(" ").split(/\s+/).filter(Boolean)).toHaveLength(901);
  expect(momentTimes("- الف (1:02:03)\nبی‌زمان")).toEqual([{ start: 3723, end: null }]);
});

test("a made file that was not delivered is sent the next time, not made and paid again", async () => {
  sendDown = 6;
  const o = await make();
  await o.request({ source: "s1", kind: "subtitles" });
  await o.idle();
  const made = count("POST /subtitle-exports");
  sendDown = 0;
  await o.request({ source: "s1", kind: "subtitles" });
  await o.idle();
  expect(count("POST /subtitle-exports")).toBe(made);
  expect(sent).toHaveLength(1);
}, 20_000);

test("one message cannot start more than five outputs", async () => {
  const o = await make();
  for (let i = 0; i < 5; i++) await o.request({ text: `متن ${i}`, kind: "as_is" });
  await expect(o.request({ text: "ششم", kind: "as_is" })).rejects.toThrow("at most 5");
  o.turn = { trace: "t2", lastAnswer: "" };
  await o.request({ text: "ششم", kind: "as_is" });
  await o.idle();
});

test("a paid result waits for the bot while it is away, and is sent once", async () => {
  botAway = 12; // much longer than three tries
  const o = await make();
  await o.request({ source: "s1", kind: "summary" });
  await o.idle();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("نکته");
  expect(o.news().text).toContain("delivered");
  expect(count("POST /promptic")).toBe(1);
}, 20_000);

test("an engine is asked again only when nothing reached the bot", async () => {
  const free = Bun.serve({ port: 0, fetch: () => new Response() }), port = free.port;
  await free.stop(true);
  let n = 0;
  const later = Bun.sleep(300).then(() => Bun.serve({ port, fetch: () => { n++; return Response.json({ uid: "x" }); } }));
  expect(await new Toolkit(`http://localhost:${port}`, () => ({})).startText("summarize", "م", "auto", undefined, "t")).toBe("x");
  expect(n).toBe(1);
  await (await later).stop(true);
  await expect(new Toolkit(`http://localhost:${port}`, () => ({}), 0).startText("summarize", "م", "auto", undefined, "t")).rejects.toThrow("unreachable");
}, 20_000);
