/**
 * The Mirza bot, seen from the agent. The bot holds the service key and the
 * messenger; every call here carries a grant it signed for one user and chat,
 * so the agent can act for, charge and write to that user only.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { DOC } from "./library.ts";
import type { Delivery, Shown } from "./outputs.ts";

/** The grant of the message or job that is worked on: it says who pays, also when newer messages came since. */
export const paying = new AsyncLocalStorage<string>();
const expired = (grant: string): boolean => {
  try { return JSON.parse(Buffer.from(grant.split(".")[0]!, "base64url").toString()).exp * 1000 < Date.now(); } catch { return false; }
};
export const payWith = <T>(grant: string | undefined, go: () => T): T => (grant && !expired(grant) ? paying.run(grant, go) : go());

export class BotError extends Error {
  constructor(public status: number) { super(`bot_${status || "unreachable"}`); }
  /** The bot is away (a restart, a deploy, no messenger yet), so nothing was sent. After a timeout it may have been. */
  get away(): boolean { return [0, 502, 503, 504].includes(this.status); }
}

export class Bot implements Delivery {
  constructor(readonly base: string, private newest: string) {}
  /** The newest one is only for work that has none of its own, or whose own ran out. */
  get grant(): string { return paying.getStore() ?? this.newest; }
  set grant(value: string) { this.newest = value; }

  auth = (): Record<string, string> => ({ authorization: `Bearer ${this.grant}` });

  private async call(method: string, path: string, body?: object | Uint8Array, headers: Record<string, string> = {}, ms = 60_000): Promise<Response> {
    const raw = body instanceof Uint8Array;
    let res: Response;
    try {
      res = await fetch(this.base + path, {
        method, signal: AbortSignal.timeout(ms),
        headers: { ...this.auth(), "content-type": raw ? "application/octet-stream" : "application/json", ...headers },
        ...(body ? { body: raw ? (body as BodyInit) : JSON.stringify(body) } : {}),
      });
    } catch (e) { throw new BotError((e as Error).name === "TimeoutError" ? 408 : 0); }
    if (!res.ok) throw new BotError(res.status);
    return res;
  }

  private async sent(res: Promise<Response>): Promise<string> { return ((await (await res).json()) as any).message_id; }

  text(text: string, replyTo?: string, result?: Shown): Promise<string> {
    return this.sent(this.call("POST", "/send", { text, reply_to: replyTo, ...(result && { title: result.title, action: result.action, task_uid: result.task }) }));
  }
  confirm(text: string, question: string, replyTo?: string): Promise<string> {
    return this.sent(this.call("POST", "/send", { text, question, reply_to: replyTo }));
  }
  file(bytes: Uint8Array, name: string, kind: "document" | "voice" | "video", caption: string, replyTo?: string): Promise<string> {
    // In a header, percent-encoded: names of files must not reach access logs.
    const meta = encodeURIComponent(JSON.stringify({ name, kind, caption: caption.slice(0, 1_000), reply_to: replyTo }));
    return this.sent(this.call("POST", "/file", bytes, { "x-file-meta": meta }, 300_000));
  }

  /** The text of a message or result of this chat; ids are the messenger's. */
  async message(id: string): Promise<{ title: string; text: string; task_uid: string; file_id?: string } | null> {
    try { return (await (await this.call("GET", `/message/${encodeURIComponent(id)}`)).json()) as any; }
    catch (e) { if (e instanceof BotError && e.status === 404) return null; throw e; }
  }

  async action(name: string, args: Record<string, string>): Promise<any> { return (await this.call("POST", "/action", { name, args })).json(); }

  private place(id: string): string { return id.startsWith(DOC) ? `/document/${id.slice(DOC.length)}` : `/engine/library/sources/${id}`; }
  async rename(id: string, title: string): Promise<void> { await this.call("PATCH", this.place(id), { title }); }
  async remove(id: string): Promise<void> { await this.call("DELETE", this.place(id)); }

  /** A chat call without tools of ours: the engine then searches the web by itself. */
  async search(question: string, model: string): Promise<string> {
    const res = await this.call("POST", "/llm/chat/completions", {
      model, messages: [{ role: "user", content: `Search the web, then answer in at most 200 words with the facts and the source links.\n\n${question}` }],
    }, {}, 60_000);
    const piece = JSON.parse((await res.text()).split("\n")[0]!.slice(6));
    const found = piece.choices[0].delta.content;
    if (!found) throw new Error("the search gave no answer");
    return found;
  }
}
