import { beforeEach, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { DAILY, Standing, whenText } from "./standing.ts";

const HOUR = 3_600_000;
let now = 0, files: any[] = [], since: Date | undefined, path = "", asked: string[] = [];
beforeEach(async () => { now = Date.parse("2026-12-27T08:00:00Z"); files = []; asked = []; path = `${await mkdtemp(`${tmpdir()}/mirza-`)}/o.json`; }); // 11:30 in Tehran, a Sunday
const file = (id: string, more = {}) => ({ id, title: id, kind: "recording", date: new Date(now).toISOString(), state: "text_ready", ...more });
const make = async () => {
  const s = new Standing(path, async (after) => { since = after; return files; }, { grant: "g", confirm: async (q: string) => { asked.push(q); return ""; } }, () => now);
  await s.open();
  return s;
};
const add = async (s: Standing, a: object) => { await (s as any).change({ action: "add", task: "کار", ...a }); await s.answer((s as any).orders.at(-1).id, true); };
const finish = async (s: Standing) => { const d = await s.due(); for (const r of d) { await s.begin(r.run); await s.end(r.run, { ok: true, acted: true }); } return d; };
const ids = async (s: Standing) => (await s.due()).map((d) => d.title);

test("only new files of the asked kind and length, when their text is ready", async () => {
  const s = await make();
  await add(s, { when: "new_file", kind: "recording", min_minutes: 5 });
  files = [file("voice", { minutes: 1 }), file("doc", { kind: "document" }), file("raw", { minutes: 9, state: "text_pending" }), file("meeting", { minutes: 30 }), file("unknown")];
  expect(await ids(s)).toEqual(["meeting", "unknown"]);
  expect(since!.getTime()).toBe(now);
  files[2].state = "text_ready";
  expect(await ids(s)).toEqual(["raw"]);
  const unknown = (s as any).orders[0].runs[1].id;
  expect(await s.begin(unknown)).toContain("length is not known");
});

test("a restart neither repeats a run nor loses one that was never started", async () => {
  const s = await make();
  await add(s, { when: "new_file" });
  files = [file("a"), file("b")];
  const [a] = await s.due();
  await s.begin(a!.run);
  const again = await make(); // a was cut off half-way, b was only given out
  expect(await ids(again)).toEqual([]);
  now += 11 * 60_000;
  expect(await ids(again)).toEqual(["b"]);
  expect(again.list()[0]!.last).toMatchObject({ title: "b" });
});

test("the daily limit holds for all orders together, and the rest comes the next day", async () => {
  const s = await make();
  await add(s, { when: "new_file" });
  await add(s, { when: "new_file" });
  files = Array.from({ length: DAILY }, (_, i) => file(`f${i}`));
  expect((await s.due()).length).toBe(DAILY); // given out, and lost with a restart
  expect(s.left).toBe(0);
  expect((await s.due()).length).toBe(0);
  now += 24 * HOUR;
  expect((await finish(s)).map((d) => d.order)).toEqual(Array(DAILY).fill("s1"));
  expect(await s.due()).toEqual([]);
  now += 24 * HOUR;
  expect((await finish(s)).map((d) => d.order)).toEqual(Array(DAILY).fill("s2"));
});

test("a time order runs once on its days, and not for a time that had passed when it was made", async () => {
  const s = await make();
  await add(s, { when: "time", at: "9:00" });
  await add(s, { when: "time", at: "21:00", days: [0] });
  expect(await s.due()).toEqual([]);
  now += 10 * HOUR; // 21:30, Sunday
  expect((await finish(s)).map((d) => d.order)).toEqual(["s2"]);
  expect(await s.due()).toEqual([]);
  now += 12 * HOUR; // 9:30, Monday
  expect((await s.due()).map((d) => d.order)).toEqual(["s1"]);
});

test("a failed run is tried three times, not when something was already done", async () => {
  const s = await make();
  await add(s, { when: "new_file" });
  files = [file("a"), file("b")];
  const [a, b] = await s.due();
  await s.begin(b!.run);
  expect(await s.end(b!.run, { ok: false, acted: true })).toBe(false);
  for (const more of [true, true, false]) {
    await s.begin(a!.run);
    expect(await s.end(a!.run, { ok: false, acted: false, reason: "timeout" })).toBe(more);
    expect(await s.due()).toEqual([]);
    now += HOUR;
    expect((await s.due()).length).toBe(more ? 1 : 0);
  }
  expect(await s.begin(a!.run)).toContain("کار"); // the user may still ask for it
});

test("switched off means off, also for a run given out before; files of the pause are not made up for", async () => {
  const s = await make();
  await add(s, { when: "new_file" });
  files = [file("a")];
  const [a] = await s.due();
  await s.set("s1", false);
  expect(await s.begin(a!.run)).toBeNull();
  now += HOUR;
  expect(await s.due()).toEqual([]);
  await s.set("s1", true);
  await s.due();
  expect(since!.getTime()).toBe(now);
  expect(await s.set("s9", true)).toBe(false);
});

test("the question says when, what, the coins and the limit; an old or refused one starts nothing", async () => {
  const s = await make();
  await (s as any).change({ action: "add", when: "new_file", kind: "recording", min_minutes: 5, task: "صورت‌جلسه", place: "bot" });
  for (const part of ["هر ضبط تازه، از ۵ دقیقه", "صورت‌جلسه", "در بات", "سکه", "۱۰ بار"]) expect(asked[0]).toContain(part);
  now += 2 * HOUR;
  expect(await s.answer("s1", true)).toContain("قدیمی");
  await (s as any).change({ action: "add", when: "time", at: "8:05", days: [6, 3], task: "x" });
  expect(await s.answer("s2", false)).toBe(await s.answer("s2", true));
  expect(s.list()).toEqual([]);
  expect(whenText({ type: "time", at: "08:05", days: [6, 3] })).toBe("شنبه، چهارشنبه، ساعت ۸:۰۵");
  expect(s.news().text).toContain("s1 declined");
  await s.news().seen();
  expect(s.news().text).toBe("");
});
