/** The few Telegram calls the bot needs, and engine Markdown shown as Telegram HTML. */
import type { Delivery } from "./outputs.ts";

const LIMIT = 3_500; // Telegram allows 4096 after entities; markup adds some

export function toHtml(md: string): string {
  return md.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/^#{1,6}\s+(.+)$/gm, (_, t) => `<b>${t.replace(/\*\*/g, "")}</b>`)
    .replace(/^(\s*)[-*]\s+/gm, "$1• ")
    .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>")
    .replace(/`([^`\n]+)`/g, "<code>$1</code>");
}

/** Split at line ends, so no piece cuts a formatted line; a very long line is cut at a space. */
export function chunks(text: string, limit = LIMIT): string[] {
  const out: string[] = [];
  let now = "";
  for (let line of text.split("\n")) {
    while (line.length > limit) {
      if (now) { out.push(now); now = ""; }
      const at = line.lastIndexOf(" ", limit);
      out.push(line.slice(0, at > 0 ? at : limit));
      line = line.slice(at > 0 ? at : limit).trimStart();
    }
    if (now.length + line.length + 1 > limit) { out.push(now); now = line; } else now = now ? `${now}\n${line}` : line;
  }
  if (now.trim()) out.push(now);
  return out.filter((c) => c.trim());
}

export class Telegram implements Delivery {
  constructor(private token: string, private chat: string, private base = "https://api.telegram.org") {}

  async call(method: string, body: object | FormData, ms = 30_000): Promise<any> {
    const form = body instanceof FormData;
    const r = await fetch(`${this.base}/bot${this.token}/${method}`, { method: "POST", signal: AbortSignal.timeout(ms), body: form ? body : JSON.stringify(body), ...(form ? {} : { headers: { "content-type": "application/json" } }) });
    const j: any = await r.json();
    if (!j.ok) throw new Error(`${method}: ${j.error_code} ${j.description}`);
    return j.result;
  }

  private reply(id?: number) { return id ? { reply_parameters: { message_id: id, allow_sending_without_reply: true } } : {}; }

  async plain(text: string): Promise<void> {
    for (const c of chunks(text)) await this.call("sendMessage", { chat_id: this.chat, text: c });
  }
  async text(markdown: string, replyTo?: number): Promise<void> {
    for (const c of chunks(markdown)) {
      const to = { chat_id: this.chat, ...this.reply(replyTo) };
      await this.call("sendMessage", { ...to, text: toHtml(c), parse_mode: "HTML" }).catch((e) => {
        if (!/parse entities|too long/.test(String(e))) throw e;
        return this.call("sendMessage", { ...to, text: c }); // odd markup: the text matters more than bold
      });
    }
  }
  async file(bytes: Uint8Array, name: string, kind: "document" | "audio" | "video", caption: string, replyTo?: number): Promise<void> {
    const f = new FormData();
    f.set("chat_id", this.chat);
    f.set("caption", caption.slice(0, 1_000));
    f.set(kind, new Blob([bytes as BlobPart]), name);
    if (kind === "video") f.set("supports_streaming", "true");
    if (replyTo) f.set("reply_parameters", JSON.stringify(this.reply(replyTo).reply_parameters));
    await this.call(`send${kind[0]!.toUpperCase()}${kind.slice(1)}`, f, 300_000);
  }
  async confirm(question: string, jobId: string, replyTo?: number): Promise<void> {
    await this.call("sendMessage", { chat_id: this.chat, text: question, ...this.reply(replyTo), reply_markup: { inline_keyboard: [[{ text: "بله، بساز", callback_data: `job:yes:${jobId}` }, { text: "نه", callback_data: `job:no:${jobId}` }]] } });
  }
}
