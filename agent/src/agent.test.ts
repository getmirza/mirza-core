import { tooBig } from "./agent";
import { expect, test } from "bun:test";
import { pieces, rank } from "./library.ts";
import { cutPoint, trimOldTools } from "./session.ts";
import { withPersianDate } from "./tools.ts";

const src = (id: string, title: string) => ({ id, title, kind: "document", date: "2026-12-24", state: "text_ready" });
const user = (n = 10) => ({ role: "user", content: "س".repeat(n), timestamp: 0 }) as any;
const bot = (n = 10) => ({ role: "assistant", content: [{ type: "text", text: "ج".repeat(n) }] }) as any;
const tool = (n: number) => ({ role: "toolResult", toolCallId: "1", toolName: "x", content: [{ type: "text", text: "م".repeat(n) }] }) as any;

test("search matches Arabic letters, half-spaces and Persian digits", () => {
  const rows = [...pieces(src("a", "الف"), "كتاب‌هاي سال ۱۴۰۵"), ...pieces(src("b", "ب"), "چیز دیگر")];
  expect(rank(rows, "کتاب 1405", 5).map((p) => p.id)).toEqual(["a"]);
  expect(rank(rows, "!!", 5)).toEqual([]);
});

test("Persian date comes from code", () => {
  expect(withPersianDate({ date: "2026-12-24" }).persian_date).toContain("۳ دی ۱۴۰۵");
});

test("only finished turns lose long tool results", () => {
  const out: any[] = trimOldTools([user(), tool(900), bot(), user(), tool(900)]);
  expect(out[1].content[0].text.length).toBeLessThan(400);
  expect(out[4].content[0].text.length).toBe(900);
});

test("compaction cuts at a user turn and keeps the newest one", () => {
  expect(cutPoint([user(), bot()])).toBeNull();
  const long = Array.from({ length: 20 }, () => [user(300), tool(300), bot(300)]).flat();
  const cut = cutPoint(long, 2_000, 800)!;
  expect((long[cut] as any).role).toBe("user");
  expect(cut).toBeGreaterThan(0);
  const huge = [user(), bot(), user(), tool(30_000), bot()];
  expect(cutPoint(huge, 2_000, 800)).toBe(2);
});

test("a file without text is found by its title", () => {
  const source = { id: "x", title: "جزوه‌ی فیزیک", kind: "document", date: "2026-12-01", state: "no_text" };
  expect(rank(pieces(source, ""), "جزوه فیزیک", 3).map((p) => p.id)).toEqual(["x"]);
});

test("a size complaint gets the facts, other words do not", () => {
  for (const t of ["فایلم حجمش زیاده", "الان فایل برات فرستادم گفتی حجمش زیاده", "حجم فایل بیشتر از حد مجازه", "می‌گه فایل خیلی بزرگه", "فایلم حجم زیادی داره نمی‌ره", "ویسم خیلی سنگینه", "my file is too large"]) expect(tooBig(t)).toStartWith("[Too big");
  for (const t of ["جلسه‌ی دیروز رو خلاصه کن", "کارهای زیادی مونده", "یه مشکل خیلی بزرگ با همکارم دارم", "حجم فروش این ماه بیشتر شد؟", "حجم کارم زیاده", "x".repeat(400) + "حجمش زیاده"]) expect(tooBig(t)).toBe("");
});
