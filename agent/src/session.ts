/**
 * One endless session per user. Everything is kept on disk; the model sees a
 * short summary, the recent turns, and can search the rest (chat_history).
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
  await writeFile(`${file}.tmp`, JSON.stringify(value), { mode: 0o600 });
  await rename(`${file}.tmp`, file);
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

/** `at`: when the last turn ended. */
export interface Saved { summary: string; messages: AgentMessage[]; at?: string }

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
  /** The full record of the talk, never cut. */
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
