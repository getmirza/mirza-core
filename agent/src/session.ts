/**
 * The talks of one user. One is open; it goes on until the user starts a new one or
 * goes back to an earlier one. Everything is kept on disk; the model sees a short
 * summary and the recent turns of the open talk, and can search all of them (chat_history).
 */
import { appendFile, mkdir, rename, writeFile } from "node:fs/promises";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

/** Rough and high on purpose: about 3 characters of Persian per token. */
export const tokens = (m: unknown): number => Math.ceil(JSON.stringify(m).length / 3);

export const COMPACT_ABOVE = 9_000; // tokens in view before older turns are summarized
export const KEEP = 3_000; // tokens of recent turns kept word for word
const TOOL_KEEP_CHARS = 300;

/** Tool results of finished turns are cut: the model can call the tool again. */
export function trimOldTools(messages: AgentMessage[]): AgentMessage[] {
  const lastUser = messages.findLastIndex((m: any) => m.role === "user");
  return messages.map((m: any, i) => {
    // What the user is after stands in the prompt; here it would outlive its removal.
    if (m.role === "toolResult" && m.toolName === "wants" && /^\{"stopped"/.test(m.content[0]?.text ?? "")) return { ...m, content: [{ type: "text", text: "listed; call it again if needed" }] };
    if (i >= lastUser || m.role !== "toolResult") return m;
    const text = m.content.map((c: any) => c.text ?? "").join("");
    return text.length <= TOOL_KEEP_CHARS ? m : { ...m, content: [{ type: "text", text: `${text.slice(0, TOOL_KEEP_CHARS)}… [cut; call the tool again if needed]` }] };
  });
}

/** Write a file as one step, so a crash leaves the old one and never half of it. Texts of users: owner only. */
export async function writeWhole(file: string, value: unknown): Promise<void> {
  const part = `${file}.${crypto.randomUUID().slice(0, 8)}.tmp`; // two writers at once must not share it
  await writeFile(part, JSON.stringify(value), { mode: 0o600 });
  await rename(part, file);
}


/** Where to cut: the start of a user turn, so no tool call loses its result. null = no need. */
export function cutPoint(messages: AgentMessage[], above = COMPACT_ABOVE, keep = KEEP): number | null {
  if (messages.reduce((s, m) => s + tokens(m), 0) <= above) return null;
  let kept = 0;
  let cut: number | null = null;
  for (let i = messages.length - 1; i > 0; i--) {
    kept += tokens(messages[i]);
    if ((messages[i] as any).role === "user") {
      if (cut !== null && kept > keep) break;
      cut = i;
    }
  }
  return cut;
}

/** `at`: when the last turn ended. `title`: the user's first words in it. */
export interface Saved { summary: string; messages: AgentMessage[]; at?: string; id?: string; title?: string }
export interface Talk { id: string; title: string; at: string; open: boolean }
const MAX_TALKS = 50; // the words of older ones stay in the full record
const TITLE_CHARS = 60;
export const newId = (): string => crypto.randomUUID().slice(0, 8);
export const titleOf = (text: string): string => text.replace(/\s+/g, " ").trim().slice(0, TITLE_CHARS);

export class SessionStore {
  constructor(private dir: string, private key: string) {}
  private get state() { return `${this.dir}/${this.key}.json`; }
  get log() { return `${this.dir}/${this.key}.log.jsonl`; }

  async load(): Promise<Saved> {
    const f = Bun.file(this.state);
    return (await f.exists()) ? await f.json() : { summary: "", messages: [] };
  }
  async save(s: Saved): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await writeWhole(this.state, s);
  }

  private get shelf() { return `${this.dir}/${this.key}.talks.json`; }
  private async kept(): Promise<Saved[]> {
    const f = Bun.file(this.shelf);
    return (await f.exists()) ? await f.json() : [];
  }
  /** The user's talks, newest first. */
  async talks(): Promise<Talk[]> {
    const now = await this.load(), kept = (await this.kept()).filter((t) => t.id !== now.id);
    const row = (t: Saved, open: boolean): Talk => ({ id: t.id ?? "", title: t.title || "گفت‌وگوی قبلی", at: t.at ?? "", open });
    return [...(now.messages.length || now.summary ? [row(now, true)] : []), ...kept.map((t) => row(t, false))].sort((a, b) => b.at.localeCompare(a.at));
  }
  /** Put the open talk away and start a new one, or open an earlier one. False: there is no such talk. */
  async open(id?: string): Promise<boolean> {
    const now = await this.load(), kept = await this.kept();
    if (id && id === now.id) return true;
    const next = id ? kept.find((t) => t.id === id) : { summary: "", messages: [] };
    if (!next) return false;
    if (now.messages.length || now.summary) {
      if (!now.id) await this.save(Object.assign(now, { id: newId() })); // a talk from before talks had ids
      // Written before it is replaced, and under one id, so a crash between the two loses and doubles nothing.
      await writeWhole(this.shelf, [now, ...kept.filter((t) => t.id !== now.id)].slice(0, MAX_TALKS));
    }
    // What came to the chat meanwhile is not news of this talk.
    await this.save({ ...next, at: new Date().toISOString() });
    return true;
  }
  /** The full record of all talks, never cut. */
  async append(role: string, text: string): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await appendFile(this.log, `${JSON.stringify({ date: new Date().toISOString(), role, text })}\n`);
  }
  async all(): Promise<{ date: string; role: string; text: string }[]> {
    const f = Bun.file(this.log);
    if (!(await f.exists())) return [];
    return (await f.text()).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  }
}
