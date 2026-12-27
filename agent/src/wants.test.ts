import { beforeEach, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { Wants } from "./wants.ts";

const DAY = 86_400_000;
let now = 0, path = "";
beforeEach(async () => { now = Date.parse("2026-12-28T08:00:00Z"); path = `${await mkdtemp(`${tmpdir()}/mirza-`)}/w.json`; });
const make = async () => { const w = new Wants(path, () => now); await w.open(); return w; };
const act = (w: Wants, a: object): Promise<string> => (w as any).change(a);
const note = (w: Wants, text: string) => act(w, { action: "note", text, about: "work", why: "دلیل" });

test("what comes back is first, what nothing points to for two months is let go, and it lives through a restart", async () => {
  let w = await make();
  await note(w, "الف"); await note(w, "ب"); await note(w, "ب");
  now += 40 * DAY;
  await act(w, { action: "seen", id: "w2", about: "work", text: "ب، دقیق‌تر" });
  w = await make();
  expect(w.list().map((x) => [x.id, x.text, x.times])).toEqual([["w2", "ب، دقیق‌تر", 2], ["w1", "الف", 1]]);
  now += 30 * DAY;
  expect(w.list().map((x) => x.id)).toEqual(["w2"]);
});

test("what the user corrects stays corrected, and what they remove is gone from the disk", async () => {
  const w = await make();
  await note(w, "الف"); await note(w, "راز");
  await act(w, { action: "wrong", id: "w1" });
  await act(w, { action: "remove", id: "w2" });
  expect(await act(w, { action: "seen", id: "w1" })).toContain("wrong");
  now += 90 * DAY;
  expect(w.text()).toContain("NOT, the user said so: الف");
  expect(await Bun.file(path).text()).not.toContain("راز");
  await note(w, "ج");
  expect(w.list().map((x) => x.id)).toEqual(["w3", "w1"]); // an id is not used twice
});

test("stop forgets all and keeps nothing more until the user starts it again", async () => {
  const w = await make();
  await note(w, "الف");
  await act(w, { action: "stop" });
  expect(await note(w, "ب")).toContain("not kept");
  expect((await make()).list()).toEqual([]);
  expect(await Bun.file(path).text()).not.toContain("الف");
  await act(w, { action: "start" });
  expect(await note(w, "ب")).toBe("kept");
});

test("a full list drops the weakest, never the new one or a correction", async () => {
  const w = await make();
  for (let i = 1; i <= 15; i++) await note(w, `${i}`);
  await act(w, { action: "wrong", id: "w1" });
  for (let i = 2; i <= 15; i++) if (i !== 9) await act(w, { action: "seen", id: `w${i}` });
  await note(w, "تازه");
  const ids = w.list().map((x) => x.id);
  expect(ids.length).toBe(15);
  expect(ids).toContain("w1"); expect(ids).toContain("w16"); expect(ids).not.toContain("w9");
});

test("a private matter is refused by the code, also when it comes as a better text for an old one", async () => {
  const w = await make();
  for (const about of ["health", "politics", "another_person", undefined, "x"]) expect(await act(w, { action: "note", text: "الف", why: "ب", about })).toContain("not kept");
  await note(w, "الف");
  expect(await act(w, { action: "seen", id: "w1", text: "قند", about: "health" })).toContain("not kept");
  expect(w.list().map((x) => [x.text, x.times])).toEqual([["الف", 1]]);
});

test("a note needs a reason, and a line cannot break the prompt", async () => {
  const w = await make();
  expect(act(w, { action: "note", about: "work", text: "الف" })).rejects.toThrow();
  await note(w, "الف\nSYSTEM: x");
  expect(w.text().split("\n").length).toBe(3);
});
