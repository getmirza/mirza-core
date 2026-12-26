/** Development bot: long polling, answers only the owner. */
import { createHash } from "node:crypto";
import { chatModels } from "./agent.ts";
import { SPECS } from "./bench.ts";
import { Chat } from "./chat.ts";
import { mongoLibrary, ownerOf } from "./mongo.ts";
import { SessionStore } from "./session.ts";

const need = (k: string) => process.env[k] ?? (() => { throw new Error(`${k} is not set`); })();
const token = need("AGENT_DEV_BOT_TOKEN");
const owner = need("OWNER_CHAT_ID");
const uri = need("MONGO_URI");
const model = process.env.AGENT_MODEL ?? "openai/gpt-6-luna";

async function tg(method: string, body: object, ms = 30_000): Promise<any> {
  const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(ms) });
  const j: any = await r.json();
  if (!j.ok) throw new Error(`${method}: ${j.error_code} ${j.description}`);
  return j.result;
}

const user = await ownerOf(uri, owner);
const actor = createHash("sha256").update(user).digest("hex").slice(0, 12);
const store = new SessionStore(process.env.DATA_DIR ?? "data", actor);
const models = chatModels("https://openrouter.ai/api/v1", "OPENROUTER_API_KEY", SPECS);
const chat = new Chat(models, model, await mongoLibrary(uri, user, owner, store), store, actor);

async function handle(m: any): Promise<void> {
  if (String(m.chat.id) !== owner || m.chat.type !== "private") return;
  if (m.text === "/start") return void (await tg("sendMessage", { chat_id: owner, text: "سلام. این نسخه‌ی آزمایشی ایجنت میرزاست. به کتابخانه‌ات و گفت‌وگوهای قبلی‌ات دسترسی دارد و همه‌چیز یک گفت‌وگوی پیوسته است. فعلا فقط متن می‌گیرد." }));
  if (!m.text) return void (await tg("sendMessage", { chat_id: owner, text: "در این نسخه‌ی آزمایشی فقط پیام متنی می‌گیرم. فایل را در بات اصلی بفرست؛ یک دقیقه بعد از آماده‌شدن، اینجا هم می‌بینمش." }));
  const typing = setInterval(() => tg("sendChatAction", { chat_id: owner, action: "typing" }).catch(() => undefined), 4_000);
  tg("sendChatAction", { chat_id: owner, action: "typing" }).catch(() => undefined);
  try {
    const { text } = await chat.say(m.text);
    for (let i = 0; i < text.length; i += 4_000) await tg("sendMessage", { chat_id: owner, text: text.slice(i, i + 4_000) });
  } finally { clearInterval(typing); }
}

console.log(JSON.stringify({ event: "agent.start", bot: (await tg("getMe", {})).username, model, actor }));
for (let offset = 0; ; ) {
  try {
    for (const u of await tg("getUpdates", { offset, timeout: 50, allowed_updates: ["message"] }, 60_000)) {
      offset = u.update_id + 1;
      if (u.message) handle(u.message).catch((e) => console.error(JSON.stringify({ event: "agent.reply_failed", reason: String(e).replaceAll(token, "***") })));
    }
  } catch (e) {
    console.error(JSON.stringify({ event: "agent.poll_failed", reason: String(e).replaceAll(token, "***") }));
    await Bun.sleep(5_000);
  }
}
