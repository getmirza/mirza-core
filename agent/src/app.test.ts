import { expect, test } from "bun:test";
import { placeMoments, secondAt } from "./library.ts";
import { withMarks } from "./tools.ts";

const spoken = [{ start: 0.4, text: "سلام به همه." }, { start: 12.9, text: "بودجه را ببینیم؛" }, { start: 30, text: "این جمله در متن نیست" }, { start: 41.2, text: "تصویب شد." }];

test("spoken sentences are found in a text that is laid out differently", () => {
  const text = "گوینده ۱:\nسلام، به همه\n\nگوینده ۲:\nبودجه را ببینیم\nتصویب شد";
  const found = placeMoments(text, spoken);
  expect(found.map((m) => m.second)).toEqual([0, 12, 41]);
  expect(text.slice(found[1]!.offset)).toStartWith("بودجه");
  expect(secondAt(found, text.indexOf("ببینیم"))).toBe(12);
  expect(secondAt([], 5)).toBeUndefined();
});

test("a page gets marks far enough apart, and loses no letter", () => {
  const text = "الف ".repeat(400);
  const moments = Array.from({ length: 40 }, (_, i) => ({ offset: i * 40, second: i }));
  const marked = withMarks(text.slice(400, 1_600), 400, moments);
  expect(marked.match(/\[@\d+\]/g)).toEqual(["[@10]", "[@23]", "[@36]"]);
  expect(marked.replace(/\[@\d+\] /g, "")).toBe(text.slice(400, 1_600));
});
