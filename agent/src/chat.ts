/** One user turn: load the session, run the agent, compact when long, record what happened. */
import { chatModels, lastText, makeAgent, stamp } from "./agent.ts";
import type { Library } from "./library.ts";
import type { Outputs } from "./outputs.ts";
import { cutPoint, SessionStore, trimOldTools } from "./session.ts";

export const VERSION = "0.2.0";
const TURN_TIMEOUT_MS = 90_000;

export interface Turn { text: string; status: "ok" | "failed" }

/** Provider errors can quote the request, so only their kind is logged. */
function reasonCode(e: string): string {
  if (e === "empty_reply") return e;
  return /abort/i.test(e) ? "timeout" : `provider_${/\b[45]\d\d\b/.exec(e)?.[0] ?? "error"}`;
}

export class Chat {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private models: ReturnType<typeof chatModels>, private model: string, private lib: Library, private outputs: Outputs, private store: SessionStore, private actor: string) {}

  /** Messages of one user run one after another, so the session never forks. */
  say(text: string, messageId?: number): Promise<Turn> {
    const run = this.queue.then(() => this.turn(text, messageId));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async turn(text: string, messageId?: number): Promise<Turn> {
    const started = Date.now();
    const trace = crypto.randomUUID();
    const saved = await this.store.load();
    await this.store.append("user", text);
    const head: any[] = saved.summary ? [{ role: "user", content: `[Summary of the earlier chat]\n${saved.summary}`, timestamp: 0 }] : [];
    this.outputs.turn = { trace, replyTo: messageId, lastAnswer: lastText(saved.messages) };
    const agent = makeAgent(this.models, this.model, this.lib, this.outputs, [...head, ...saved.messages], this.actor);
    const news = this.outputs.news();
    const before = agent.state.messages.length;
    const timer = setTimeout(() => agent.abort(), TURN_TIMEOUT_MS);
    let failure: string | undefined;
    try { await agent.prompt(`${stamp()}\n${news.text}${text}`); } catch (e) { failure = String(e); }
    clearTimeout(timer);
    const fresh: any[] = agent.state.messages.slice(before);
    const reply = lastText(fresh);
    failure ??= agent.state.errorMessage ?? (reply ? undefined : "empty_reply");
    const replies = fresh.filter((m) => m.role === "assistant");
    const sum = (f: (u: any) => number) => replies.reduce((s, m) => s + f(m.usage), 0);
    // Counts only: no message text, titles or search words.
    console.log(JSON.stringify({
      at: new Date().toISOString(), event: "agent.turn", trace, actor: this.actor, surface: "telegram-dev", version: VERSION, model: this.model,
      status: failure ? "failed" : "ok", reason: failure && reasonCode(failure), ms: Date.now() - started, calls: replies.length,
      tools: fresh.filter((m) => m.role === "toolResult").map((m) => `${m.toolName}:${m.isError ? "error" : "ok"}`),
      input: sum((u) => u.input), cached: sum((u) => u.cacheRead), cache_write: sum((u) => u.cacheWrite), output: sum((u) => u.output), usd: +sum((u) => u.cost.total).toFixed(6),
    }));
    if (failure) return { text: "این بار نتوانستم جواب بدهم. لطفا دوباره بفرست.", status: "failed" };
    await this.outputs.told(news.ids);
    await this.store.append("assistant", reply);
    await this.store.save(await this.compact(saved.summary, trimOldTools([...saved.messages, ...fresh])));
    return { text: reply, status: "ok" };
  }

  private async compact(summary: string, messages: any[]) {
    const cut = cutPoint(messages);
    if (cut === null) return { summary, messages };
    const old = messages.slice(0, cut)
      .filter((m) => m.role === "user" || m.role === "assistant")
      .map((m) => `${m.role}: ${typeof m.content === "string" ? m.content : lastText([m]) || m.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("")}`)
      .join("\n");
    const model = this.models.getModel("gateway", this.model)!;
    const res = await this.models.completeSimple(model, {
      systemPrompt: "Update the running summary of a chat between a user and the assistant Mirza. Keep: facts and preferences the user stated, decisions, open requests, and names and ids of files discussed. Drop small talk. At most 250 words, in the chat's language. Answer with the summary only.",
      messages: [{ role: "user", content: `Summary so far:\n${summary || "(none)"}\n\nNew messages:\n${old}`, timestamp: Date.now() }],
    }, { reasoning: "low" });
    const next = lastText([res as any]);
    const ok = res.stopReason === "stop" && next.length > 0;
    console.log(JSON.stringify({ at: new Date().toISOString(), event: "agent.compact", actor: this.actor, version: VERSION, status: ok ? "ok" : "failed", dropped: cut, usd: res.usage.cost.total }));
    return ok ? { summary: next, messages: messages.slice(cut) } : { summary, messages };
  }
}
