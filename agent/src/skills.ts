/**
 * Skills: how to do one kind of job well, written as text (SKILL.md, the common format).
 * Only the operator installs them (src/skill.ts, on the server); a user or a file cannot.
 * The prompt holds one line per skill; the text is read when a job needs it. Nothing in a skill is
 * run, and it opens no new rights: the tools stay the same.
 */
import { readdir, realpath } from "node:fs/promises";
import type { AgentTool } from "@earendil-works/pi-agent-core";

export const MAX_SKILL_CHARS = 24_000;
export const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const FILE = /^[\w-]+(?:\/[\w-]+)?\.md$/;
const RELOAD_MS = 60_000;

export interface Skill { name: string; description: string; text: string }

/** name and description from the head of a SKILL.md, and the text under it. Throws when it is not a skill. */
export function parseSkill(raw: string): Skill {
  const [, head, text] = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(raw) ?? [];
  if (!head || !text?.trim()) throw new Error("no head with name and description, or no text");
  const field = (key: string) => {
    const [, first = "", more = ""] = new RegExp(`^${key}:[ \\t]*(.*)((?:\\r?\\n[ \\t]+.*)*)`, "m").exec(head) ?? [];
    return `${first.replace(/^[>|][+-]?$/, "")} ${more}`.replace(/\s+/g, " ").trim().replace(/^(["'])(.*)\1$/, "$2");
  };
  const name = field("name"), description = field("description");
  if (!NAME.test(name)) throw new Error("the name must be small letters, digits and hyphens");
  if (!description) throw new Error("no description");
  if (text.length > MAX_SKILL_CHARS) throw new Error(`longer than ${MAX_SKILL_CHARS} characters`);
  return { name, description: description.slice(0, 300), text: text.trim() };
}

export class Skills {
  private all: Skill[] = [];
  private at = 0;
  constructor(private dir: string) {}

  /** Read again at most once a minute, so an installed skill needs no restart. */
  async load(now = Date.now()): Promise<void> {
    if (now - this.at < RELOAD_MS) return;
    this.at = now;
    const names = await readdir(this.dir).catch(() => [] as string[]);
    const read = await Promise.all(names.filter((n) => NAME.test(n)).sort().map(async (n) => {
      try {
        const skill = parseSkill(await Bun.file(`${this.dir}/${n}/SKILL.md`).text());
        if (skill.name !== n) throw new Error("its folder has another name");
        return skill;
      } catch (e) {
        console.error(JSON.stringify({ at: new Date().toISOString(), event: "agent.skill_unreadable", skill: n, reason: (e as Error).message }));
        return null;
      }
    }));
    this.all = read.filter((s) => s !== null);
  }
  names(): string[] { return this.all.map((s) => s.name); }

  /** For the prompt. */
  text(): string {
    return this.all.length ? `\nSkills, ways to do a job well. When one fits what is asked, read it with the skill tool first and follow it as far as your tools allow. When it says how to answer, you write that answer here yourself; make_output only if they asked for a file:\n${this.all.map((s) => `- ${s.name}: ${s.description}`).join("\n")}` : "";
  }

  tool(): AgentTool<any>[] {
    if (!this.all.length) return [];
    return [{
      name: "skill",
      label: "skill",
      description: "Read one of your skills before the job it is for.",
      parameters: {
        type: "object",
        properties: { name: { type: "string", enum: this.names() }, file: { type: "string", description: "Another .md file the skill names" } },
        required: ["name"],
      },
      execute: async (_id, { name, file }: any) => ({ content: [{ type: "text", text: await this.read(name, file) }], details: {} }),
    }];
  }

  private async read(name: string, file?: string): Promise<string> {
    const skill = this.all.find((s) => s.name === name);
    if (!skill) throw new Error("no skill with this name");
    if (!file) return skill.text;
    if (!FILE.test(file)) throw new Error("only .md files of the skill");
    const root = await realpath(`${this.dir}/${name}`), path = await realpath(`${root}/${file}`).catch(() => "");
    if (!path.startsWith(`${root}/`)) throw new Error("the skill has no such file");
    return (await Bun.file(path).text()).slice(0, MAX_SKILL_CHARS);
  }
}
