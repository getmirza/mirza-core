import { beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { install } from "./skill.ts";
import { MAX_SKILL_CHARS, parseSkill, Skills } from "./skills.ts";

let dir = "", from = "";
const head = (name: string, about = "Writes a letter") => `---\nname: ${name}\ndescription: ${about}\n---\n`;
beforeEach(async () => { dir = await mkdtemp(`${tmpdir()}/skills-`); from = await mkdtemp(`${tmpdir()}/from-`); });
const read = (s: Skills, args: object) => s.tool()[0]!.execute("1", args).then((r: any) => r.content[0].text);

test("a head is read in its usual shapes; what is not a skill is refused", () => {
  expect(parseSkill(`${head("letter")}Do it`)).toEqual({ name: "letter", description: "Writes a letter", text: "Do it" });
  expect(parseSkill('---\nname: "letter"\ndescription: >-\n  one\n  two\nlicense: x\n---\nDo it').description).toBe("one two");
  for (const bad of ["Do it", `${head("../x")}Do it`, `${head("letter")}  `, "---\nname: a\n---\nDo it", head("letter") + "x".repeat(MAX_SKILL_CHARS + 1)]) expect(() => parseSkill(bad)).toThrow();
});

test("an installed skill is in the prompt and readable; only its text files are copied", async () => {
  await Bun.write(`${from}/SKILL.md`, `${head("letter")}See more.md`);
  await Bun.write(`${from}/more.md`, "more words");
  await Bun.write(`${from}/run.sh`, "rm -rf /");
  await Bun.write(`${dir}/secret.md`, "secret");
  await symlink(`${dir}/secret.md`, `${from}/link.md`);
  expect(await install(from, "", dir)).toBe("letter");
  expect(await install(from, "", dir)).toBe("letter"); // again = update
  expect((await readdir(`${dir}/letter`)).sort()).toEqual(["SKILL.md", "more.md"]);
  const skills = new Skills(dir);
  await skills.load();
  expect(skills.text()).toContain("- letter: Writes a letter");
  expect(await read(skills, { name: "letter" })).toBe("See more.md");
  expect(await read(skills, { name: "letter", file: "more.md" })).toBe("more words");
  for (const file of ["../secret.md", "/etc/passwd", "run.sh", "none.md"]) expect(read(skills, { name: "letter", file })).rejects.toThrow();
});

test("without skills nothing changes, and one broken skill does not hide the others", async () => {
  const none = new Skills(`${dir}/nowhere`);
  await none.load();
  expect([none.text(), none.tool()]).toEqual(["", []]);
  await mkdir(`${dir}/broken`);
  await Bun.write(`${dir}/broken/SKILL.md`, "no head");
  await Bun.write(`${dir}/fine/SKILL.md`, `${head("fine")}Do it`);
  const skills = new Skills(dir);
  await skills.load();
  expect(skills.names()).toEqual(["fine"]);
});
