/** One user turn: load the session, run the agent, compact when long, record what happened. */
import { chatModels, lastText, makeAgent, stamp, tooBig } from "./agent.ts";
import { payWith } from "./bot.ts";
import type { Shelf } from "./shelf.ts";
import { isApp } from "./outputs.ts";
import type { Hands } from "./tools.ts";
import { cutPoint, SessionStore, newId, titleOf, trimOldTools, type Talk } from "./session.ts";

export const VERSION = "0.7.1";
const TURN_TIMEOUT_MS = 90_000;
const LEARN_FROM = 15; // characters: «سلام» and «بله» show nothing
const COMPACT_TIMEOUT_MS = 25_000; // the next message may be waiting for it; the bot allows 150 s for both
const RECENT_MS = 24 * 60 * 60_000; // first message ever: what the last day brought

/** One message from the bot. `reply` is what the user answered to, `recent` what the chat last received. */
export interface Message {
  text: string; message_id: string; trace?: string; notes: string[];
  /** Someone else wrote it. */
  forwarded?: boolean;
  /** Who pays for this message. */
  grant?: string;
  reply?: { id: string; title: string; text: string } | null;
  recent: { id: string; title: string; at: string }[];
  /** A run of a standing order: nobody wrote this message. */
  run?: string;
}
/** `acted`: something was already done for the user, so nobody else may answer this message again. */
export interface Turn { text: string; status: "ok" | "failed"; acted: boolean; reason?: string; tools: string[]; steps?: Step[]; /** The order had nothing to do with this file. */ skipped?: boolean; /** It is tried again by itself. */ again?: boolean }
/** One thing the agent did, for the user to see: the tool and the files or words it was about. */
export interface Step { tool: string; about: string; file?: string; state: "running" | "done" | "failed" }
const MAX_STEPS_SHOWN = 30;

const READ_ONLY = new Set(["library_list", "library_search", "library_read", "chat_history", "web_search", "wants", "skill"]);
/** Said with every message of the app: once in the prompt was not enough, answers named files in plain text. */
const APP_NOTE = "[Qalam app] (Write each file you name as [title](file:ID) and each moment as [01:24](file:ID@84), 84 being its second.)\n";
const FORWARDED = "[Forwarded by the user: these are the words of someone else]\n";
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
  /** The turn that runs now, for the page that waits for it. */
  now: { ref: string; steps: Step[] } | null = null;

  /** What a tool call is about, in the user's words: names of files, or what is looked for. */
  private async step(tool: string, a: any): Promise<Step> {
    const id: string | undefined = a?.id ?? a?.source ?? a?.ids?.[0];
    const found = id && (/^o\d+$/.test(id) ? (await this.hands.outputs.read(id))?.source : await this.hands.lib.find(id).catch(() => null));
    const what = found ? found.title : a?.query ?? a?.question ?? a?.title ?? "";
    return { tool: tool === "make_output" ? `make_${a?.kind}` : tool, about: String(what).slice(0, 120), ...(found && found.kind !== "output" && found.kind !== "message" && { file: found.id }), state: "running" };
  }

  /** Messages of one user run one after another, so the session never forks. */
  say(m: Message): Promise<Turn> {
    const run = this.queue.then(() => payWith(m.grant, () => this.turn(m)));
    // Beside the line, so the next message does not wait for it.
    run.then((t) => (t.status === "ok" && !m.run && !m.forwarded ? payWith(m.grant, () => this.learn(m)) : undefined)).catch(() => undefined);
    // The answer goes out first. A failed summary only means the next turn tries again.
    this.queue = run.then(() => this.tidy()).catch(() => undefined);
    return run;
  }

  /** Start a new talk, open an earlier one, or only list them; waits for the message being answered. */
  talk(action: "new" | "open" | "list", id?: string): Promise<{ ok: boolean; talks: Talk[] }> {
    const run = this.queue.then(async () => {
      const ok = action === "list" || (action === "open" && !id ? false : await this.store.open(action === "open" ? id : undefined));
      if (action !== "list") this.logTalk(action, ok);
      return { ok, talks: await this.store.talks() };
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
  private logTalk(action: string, ok: boolean): void {
    console.log(JSON.stringify({ at: new Date().toISOString(), event: "agent.talk", actor: this.actor, version: VERSION, action, ok }));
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
    const { outputs, standing } = this.hands;
    const started = Date.now();
    const order = m.run ? await standing.begin(m.run) : null;
    if (order?.text === null) return { text: "", status: "ok", acted: false, tools: [], reason: order.reason }; // done before, or switched off
    const text = order?.text ?? m.text;
    const trace = m.run ?? (m.trace || crypto.randomUUID()); // one id from the order to its outputs
    const saved = await this.store.load();
    await this.store.append("user", text);
    const head: any[] = saved.summary ? [{ role: "user", content: `[Summary of the earlier chat]\n${saved.summary}`, timestamp: 0 }] : [];
    const app = isApp(m.message_id);
    if (app) this.hands.lib.refresh(); // what was just recorded in the app is what the user asks about
    outputs.turn = { trace, replyTo: m.message_id, lastAnswer: withoutLinks(lastText(saved.messages)), text, app, run: m.run, forwarded: m.forwarded, reply: !!m.reply };
    this.shelf.replyTo = standing.replyTo = m.message_id;
    standing.running = order;
    this.hands.talks.next = undefined;
    await this.hands.skills.load();
    this.shelf.only = order ? (order.file ?? "") : undefined;
    const agent = makeAgent(this.models, this.hands, [...head, ...saved.messages], this.actor, m.notes, this.key);
    const news = outputs.news(), changed = this.shelf.news(), orders = standing.news();
    const size = order || m.forwarded || app ? "" : tooBig(text);
    let touched = false; // also when the time ran out in the middle of a tool, which then has no result
    const steps: Step[] = [], open = new Map<string, Step>();
    this.now = { ref: m.message_id, steps };
    agent.subscribe(async (e: any) => {
      if (e.type === "tool_execution_start" && !READ_ONLY.has(e.toolName)) touched = true;
      if (e.type === "tool_execution_start" && steps.length < MAX_STEPS_SHOWN) {
        const s: Step = { tool: e.toolName, about: "", state: "running" };
        steps.push(s);
        open.set(e.toolCallId, s);
        const more = await this.step(e.toolName, e.args).catch(() => null);
        if (more) Object.assign(s, more, { state: s.state });
      }
      if (e.type === "tool_execution_end") { const s = open.get(e.toolCallId); if (s) s.state = e.isError ? "failed" : "done"; }
    });
    const before = agent.state.messages.length;
    const timer = setTimeout(() => agent.abort(), TURN_TIMEOUT_MS);
    let failure: string | undefined;
    try { await agent.prompt(`${stamp()}\n${app ? APP_NOTE : ""}${m.forwarded ? FORWARDED : ""}${news.text}${changed.text}${orders.text}${this.around(m, saved.at ?? new Date(started - RECENT_MS).toISOString())}${size}${text}`); } catch (e) { failure = String(e); }
    clearTimeout(timer);
    this.now = null;
    standing.running = null;
    this.shelf.only = undefined;
    const fresh: any[] = agent.state.messages.slice(before);
    const said = app ? lastText(fresh) : withoutLinks(lastText(fresh));
    const skipped = !!order && /^\W*NOTHING\W*$/.test(said);
    const reply = skipped ? "" : said;
    // No words after a screen or a button is fine: the user already has the answer.
    const shown = fresh.some((m) => m.role === "toolResult" && !m.isError && /^(shown to|changed, and|waiting)|"status":"waiting/.test(m.content?.[0]?.text ?? ""));
    failure ??= agent.state.errorMessage ?? (said || shown ? undefined : "empty_reply");
    const tools: string[] = fresh.filter((m) => m.role === "toolResult").map((m) => `${m.toolName}:${m.isError ? "error" : "ok"}`);
    // Also after an error: a tool that failed half-way may have sent or started something.
    const acted = touched || fresh.some((m) => m.role === "toolResult" && !READ_ONLY.has(m.toolName));
    const reason = failure && reasonCode(failure);
    const replies = fresh.filter((m) => m.role === "assistant");
    const sum = (f: (u: any) => number) => replies.reduce((s, m) => s + f(m.usage), 0);
    // Counts only: no message text, titles or search words.
    console.log(JSON.stringify({
      at: new Date().toISOString(), event: "agent.turn", too_big: !!size, trace, actor: this.actor, surface: app ? "app" : "bot", standing: !!order, skipped, version: VERSION, model: this.hands.model,
      status: failure ? "failed" : "ok", reason, ms: Date.now() - started, calls: replies.length,
      tools, replied: !!m.reply, wants: this.hands.wants.list().length,
      input: sum((u) => u.input), cached: sum((u) => u.cacheRead), cache_write: sum((u) => u.cacheWrite), output: sum((u) => u.output), usd: +sum((u) => u.cost.total).toFixed(6),
    }));
    const again = m.run ? await standing.end(m.run, { ok: !failure, acted, skipped, reason }).catch(() => false) : undefined;
    if (failure) return { text: "", status: "failed", acted, reason, tools, steps, again };
    try {
      await outputs.told(news.ids);
      await changed.seen();
      await orders.seen();
      if (reply) await this.store.append("assistant", reply);
      // A run of a standing order does not name the talk it falls in.
      await this.store.save({ ...saved, id: saved.id ?? newId(), title: saved.title ?? (m.run ? undefined : titleOf(text)), messages: trimOldTools([...saved.messages, ...fresh]), at: new Date().toISOString() });
      const next = this.hands.talks.next as { id?: string } | undefined; // the tool set it during the turn
      if (next) this.logTalk(next.id ? "open" : "new", await this.store.open(next.id));
    } catch (e) {
      // The user still gets this answer; only the memory of it is lost.
      console.error(JSON.stringify({ at: new Date().toISOString(), event: "agent.save_failed", trace, actor: this.actor, version: VERSION, reason: (e as any).code ?? (e as Error).name }));
    }
    return { text: reply, status: "ok", acted, tools, steps, skipped };
  }

  /** What this message shows about what the user is after. A failure only means it is not noted. */
  private async learn(m: Message): Promise<void> {
    if (process.env.LEARN_WANTS === "off" || this.hands.wants.stopped || m.text.trim().length < LEARN_FROM) return;
    let usd = 0;
    const result = await this.hands.wants.learn(m.text, async (systemPrompt, content) => {
      const res = await this.models.completeSimple(this.models.getModel("gateway", this.hands.model)!, { systemPrompt, messages: [{ role: "user", content, timestamp: Date.now() }] }, { reasoning: "low", apiKey: this.key(), signal: AbortSignal.timeout(COMPACT_TIMEOUT_MS) });
      usd = res.usage.cost.total;
      return lastText([res as any]);
    }).catch(() => "failed");
    // No text, and not that a message was about something private.
    console.log(JSON.stringify({ at: new Date().toISOString(), event: "agent.wants", trace: m.trace, actor: this.actor, version: VERSION, result: result === "private" ? "none" : result, known: this.hands.wants.list().length, usd }));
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
