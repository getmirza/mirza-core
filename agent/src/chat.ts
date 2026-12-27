/** One user turn: load the session, run the agent, compact when long, record what happened. */
import { chatModels, lastText, makeAgent, stamp } from "./agent.ts";
import type { Shelf } from "./shelf.ts";
import { isApp } from "./outputs.ts";
import type { Hands } from "./tools.ts";
import { cutPoint, SessionStore, trimOldTools } from "./session.ts";

export const VERSION = "0.4.2";
const TURN_TIMEOUT_MS = 90_000;
const COMPACT_TIMEOUT_MS = 25_000; // the next message may be waiting for it; the bot allows 150 s for both
const RECENT_MS = 24 * 60 * 60_000; // first message ever: what the last day brought

/** One message from the bot. `reply` is what the user answered to, `recent` what the chat last received. */
export interface Message {
  text: string; message_id: string; trace?: string; notes: string[];
  reply?: { id: string; title: string; text: string } | null;
  recent: { id: string; title: string; at: string }[];
}
/** `acted`: something was already done for the user, so nobody else may answer this message again. */
export interface Turn { text: string; status: "ok" | "failed"; acted: boolean; reason?: string; tools: string[] }

const READ_ONLY = new Set(["library_list", "library_search", "library_read", "chat_history", "web_search"]);
/** Said with every message of the app: once in the prompt was not enough, answers named files in plain text. */
const APP_NOTE = "[Qalam app] (Write each file you name as [title](file:ID) and each moment as [01:24](file:ID@84), 84 being its second.)\n";
/** Links to library files work only in the app. */
const withoutLinks = (s: string) => s.replace(/\[([^\]]*)\]\(file:[^)]*\)/g, "$1");
const quote = (s: string) => s.replace(/\s+/g, " ").slice(0, 80);

/** Provider errors can quote the request, so only their kind is logged. */
function reasonCode(e: string): string {
  if (e === "empty_reply") return e;
  return /abort/i.test(e) ? "timeout" : `provider_${/\b[45]\d\d\b/.exec(e)?.[0] ?? "error"}`;
}

export class Chat {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private models: ReturnType<typeof chatModels>, private hands: Hands, private store: SessionStore, private actor: string, private key: () => string) {}
  private get shelf(): Shelf { return this.hands.shelf; }

  /** Messages of one user run one after another, so the session never forks. */
  say(m: Message): Promise<Turn> {
    const run = this.queue.then(() => this.turn(m));
    // The answer goes out first. A failed summary only means the next turn tries again.
    this.queue = run.then(() => this.tidy()).catch(() => undefined);
    return run;
  }

  /** What happened in the chat outside this session, in as few words as possible. */
  private around(m: Message, since: string): string {
    const fresh = m.recent.filter((r) => r.at > since && r.id !== m.reply?.id && !this.hands.outputs.sent(r.id.slice(1)));
    if (fresh.length) this.hands.lib.refresh(); // they are new files of the library too
    const lines = fresh.length ? [`[New in chat, newest first: ${fresh.map((r) => `${r.id} "${quote(r.title)}"`).join("; ")}]`] : [];
    if (m.reply) lines.push(m.reply.id ? `[Replied to ${m.reply.id} "${quote(m.reply.title)}": ${m.reply.text}]` : "[Replied to a message whose text is not available]");
    return lines.map((l) => `${l}\n`).join("");
  }

  private async turn(m: Message): Promise<Turn> {
    const { text } = m, { outputs } = this.hands;
    const started = Date.now();
    const trace = m.trace || crypto.randomUUID();
    const saved = await this.store.load();
    await this.store.append("user", text);
    const head: any[] = saved.summary ? [{ role: "user", content: `[Summary of the earlier chat]\n${saved.summary}`, timestamp: 0 }] : [];
    const app = isApp(m.message_id);
    if (app) this.hands.lib.refresh(); // what was just recorded in the app is what the user asks about
    outputs.turn = { trace, replyTo: m.message_id, lastAnswer: withoutLinks(lastText(saved.messages)), text, app };
    this.shelf.replyTo = m.message_id;
    const agent = makeAgent(this.models, this.hands, [...head, ...saved.messages], this.actor, m.notes, this.key);
    const news = outputs.news(), changed = this.shelf.news();
    const before = agent.state.messages.length;
    const timer = setTimeout(() => agent.abort(), TURN_TIMEOUT_MS);
    let failure: string | undefined;
    try { await agent.prompt(`${stamp()}\n${app ? APP_NOTE : ""}${news.text}${changed.text}${this.around(m, saved.at ?? new Date(started - RECENT_MS).toISOString())}${text}`); } catch (e) { failure = String(e); }
    clearTimeout(timer);
    const fresh: any[] = agent.state.messages.slice(before);
    const reply = app ? lastText(fresh) : withoutLinks(lastText(fresh));
    // No words after a screen or a button is fine: the user already has the answer.
    const shown = fresh.some((m) => m.role === "toolResult" && !m.isError && /^(shown to|changed, and|waiting)|"status":"waiting/.test(m.content?.[0]?.text ?? ""));
    failure ??= agent.state.errorMessage ?? (reply || shown ? undefined : "empty_reply");
    const tools: string[] = fresh.filter((m) => m.role === "toolResult").map((m) => `${m.toolName}:${m.isError ? "error" : "ok"}`);
    // Also after an error: a tool that failed half-way may have sent or started something.
    const acted = fresh.some((m) => m.role === "toolResult" && !READ_ONLY.has(m.toolName));
    const reason = failure && reasonCode(failure);
    const replies = fresh.filter((m) => m.role === "assistant");
    const sum = (f: (u: any) => number) => replies.reduce((s, m) => s + f(m.usage), 0);
    // Counts only: no message text, titles or search words.
    console.log(JSON.stringify({
      at: new Date().toISOString(), event: "agent.turn", trace, actor: this.actor, surface: app ? "app" : "bot", version: VERSION, model: this.hands.model,
      status: failure ? "failed" : "ok", reason, ms: Date.now() - started, calls: replies.length,
      tools, replied: !!m.reply,
      input: sum((u) => u.input), cached: sum((u) => u.cacheRead), cache_write: sum((u) => u.cacheWrite), output: sum((u) => u.output), usd: +sum((u) => u.cost.total).toFixed(6),
    }));
    if (failure) return { text: "", status: "failed", acted, reason, tools };
    try {
      await outputs.told(news.ids);
      await changed.seen();
      if (reply) await this.store.append("assistant", reply);
      await this.store.save({ summary: saved.summary, messages: trimOldTools([...saved.messages, ...fresh]), at: new Date().toISOString() });
    } catch (e) {
      // The user still gets this answer; only the memory of it is lost.
      console.error(JSON.stringify({ at: new Date().toISOString(), event: "agent.save_failed", trace, actor: this.actor, version: VERSION, reason: (e as any).code ?? (e as Error).name }));
    }
    return { text: reply, status: "ok", acted, tools };
  }

  /** Turn the oldest part of a long session into a summary. */
  private async tidy(): Promise<void> {
    const saved = await this.store.load(), { summary, messages } = saved as { summary: string; messages: any[] };
    const cut = cutPoint(messages);
    if (cut === null) return;
    const old = messages.slice(0, cut)
      .filter((m) => m.role === "user" || m.role === "assistant")
      .map((m) => `${m.role}: ${typeof m.content === "string" ? m.content : lastText([m]) || m.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("")}`)
      .join("\n");
    const model = this.models.getModel("gateway", this.hands.model)!;
    const log = (status: string, usd = 0) => console.log(JSON.stringify({ at: new Date().toISOString(), event: "agent.compact", actor: this.actor, version: VERSION, status, dropped: cut, usd }));
    const res = await this.models.completeSimple(model, {
      systemPrompt: "Update the running summary of a chat between a user and the assistant Mirza. Keep: facts and preferences the user stated, decisions, open requests, and names and ids of files discussed. Drop small talk. At most 250 words, in the chat's language. Answer with the summary only.",
      messages: [{ role: "user", content: `Summary so far:\n${summary || "(none)"}\n\nNew messages:\n${old}`, timestamp: Date.now() }],
    }, { reasoning: "low", apiKey: this.key(), signal: AbortSignal.timeout(COMPACT_TIMEOUT_MS) }).catch((e) => { log("failed"); throw e; });
    const next = lastText([res as any]);
    const ok = res.stopReason === "stop" && next.length > 0;
    log(ok ? "ok" : "failed", res.usage.cost.total);
    if (ok) await this.store.save({ ...saved, summary: next, messages: messages.slice(cut) });
  }
}
