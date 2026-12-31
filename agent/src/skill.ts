/**
 * For the operator, on the server: install, list or remove the agent's skills.
 *   bun src/skill.ts install <folder or git address> [folder inside it]
 *   bun src/skill.ts list | remove <name>
 * Only .md files are copied; scripts are left out, because the agent runs none. Read a skill before
 * installing it: the agent follows it for every user.
 */
import { cp, lstat, mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { NAME, parseSkill } from "./skills.ts";

const dir = process.env.SKILLS_DIR ?? join(homedir(), ".local/share/mirza-agent/skills");

export async function install(from: string, inside = "", to = dir): Promise<string> {
  const temp = await mkdtemp(join(tmpdir(), "mirza-skill-"));
  try {
    let source = from;
    if (/^(https:\/\/|git@)/.test(from)) {
      source = join(temp, "repo");
      const git = Bun.spawnSync(["git", "clone", "-q", "--depth", "1", "--", from, source], { stderr: "inherit" });
      if (!git.success) throw new Error("could not get the repository");
    }
    source = join(source, inside);
    const { name } = parseSkill(await Bun.file(join(source, "SKILL.md")).text());
    const ready = join(temp, name);
    await cp(source, ready, {
      recursive: true,
      // Links could point at secrets of the server.
      filter: async (path) => { const s = await lstat(path); return !/\/(\.git|node_modules)$/.test(path) && (s.isDirectory() || (s.isFile() && path.endsWith(".md"))); },
    });
    await mkdir(to, { recursive: true });
    const next = join(to, `.${name}.new`);
    await rm(next, { recursive: true, force: true });
    await cp(ready, next, { recursive: true });
    await rm(join(to, name), { recursive: true, force: true });
    await rename(next, join(to, name));
    return name;
  } finally { await rm(temp, { recursive: true, force: true }); }
}

if (import.meta.main) {
  const [what, a = "", b] = process.argv.slice(2);
  if (what === "install" && a) console.log(`installed: ${await install(a, b)} (used within a minute)`);
  else if (what === "list") console.log((await readdir(dir).catch(() => [])).filter((n) => NAME.test(n)).join("\n") || "none");
  else if (what === "remove" && NAME.test(a)) { await rm(join(dir, a), { recursive: true }); console.log(`removed: ${a}`); }
  else { console.error("install <folder or git address> [folder inside it] | list | remove <name>"); process.exit(1); }
}
