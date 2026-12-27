/** Development bot: long polling, answers only the owner. */
import { createHash } from "node:crypto";
import { chatModels } from "./agent.ts";
import { SPECS } from "./bench.ts";
import { Chat, VERSION } from "./chat.ts";
import { mongoLibrary, ownerOf } from "./mongo.ts";
import { Outputs } from "./outputs.ts";
import { SessionStore } from "./session.ts";
import { Telegram } from "./telegram.ts";
import { Toolkit } from "./toolkit.ts";

const need = (k: string) => process.env[k] ?? (() => { throw new Error(`${k} is not set`); })();
const token = need("AGENT_DEV_BOT_TOKEN");
const owner = need("OWNER_CHAT_ID");
const uri = need("MONGO_URI");
const model = process.env.AGENT_MODEL ?? "openai/gpt-6-luna";

const tg = new Telegram(token, owner);

const user = await ownerOf(uri, owner);
const actor = createHash("sha256").update(user).digest("hex").slice(0, 12);
const store = new SessionStore(process.env.DATA_DIR ?? "data", actor);
const models = chatModels("https://openrouter.ai/api/v1", "OPENROUTER_API_KEY", SPECS);
const lib = await mongoLibrary(uri, user, owner, store);
// The owner's own API key: engines act for and charge that account only.
const key = process.env.MIRZA_API_KEY;
const engines = key ? new Toolkit(process.env.TOOLKIT_URL ?? "http://ai-toolkit:8000/api/ai/v1", process.env.MEDIA_URL ?? "http://media:8000/api/media/v1", key) : null;
const outputs = new Outputs(process.env.DATA_DIR ?? "data", actor, VERSION, lib, engines, tg);
await outputs.open();
const chat = new Chat(models, model, lib, outputs, store, actor);

async function handle(m: any): Promise<void> {
  if (String(m.chat.id) !== owner || m.chat.type !== "private") return;
  if (m.text === "/start") return tg.plain("سلام. این نسخه‌ی آزمایشی ایجنت میرزاست. به کتابخانه‌ات و گفت‌وگوهای قبلی‌ات دسترسی دارد، خروجی می‌سازد (جزوه، خلاصه، پی‌دی‌اف، ورد، زیرنویس، صدا) و همه‌چیز یک گفت‌وگوی پیوسته است. فعلا فقط متن می‌گیرد.");
  if (!m.text) return tg.plain("در این نسخه‌ی آزمایشی فقط پیام متنی می‌گیرم. فایل را در بات اصلی بفرست؛ یک دقیقه بعد از آماده‌شدن، اینجا هم می‌بینمش.");
  const type = () => void tg.call("sendChatAction", { chat_id: owner, action: "typing" }).catch(() => undefined);
  const typing = setInterval(type, 4_000);
  type();
  try { await tg.plain((await chat.say(m.text, m.message_id)).text); } finally { clearInterval(typing); }
}

async function tap(q: any): Promise<void> {
  tg.call("answerCallbackQuery", { callback_query_id: q.id }).catch(() => undefined);
  const [, choice, id] = /^job:(yes|no):(o\d+)$/.exec(q.data ?? "") ?? [];
  if (String(q.from.id) !== owner || !id || !q.message) return;
  await tg.call("editMessageText", { chat_id: owner, message_id: q.message.message_id, text: await outputs.answer(id, choice === "yes") });
}

const lost = (event: string) => (e: unknown) => console.error(JSON.stringify({ at: new Date().toISOString(), event, reason: String(e).replaceAll(token, "***") }));
console.log(JSON.stringify({ event: "agent.start", version: VERSION, bot: (await tg.call("getMe", {})).username, model, actor, outputs: !!engines }));
for (let offset = 0; ; ) {
  try {
    for (const u of await tg.call("getUpdates", { offset, timeout: 50, allowed_updates: ["message", "callback_query"] }, 60_000)) {
      offset = u.update_id + 1;
      if (u.message) handle(u.message).catch(lost("agent.reply_failed"));
      if (u.callback_query) tap(u.callback_query).catch(lost("agent.tap_failed"));
    }
  } catch (e) {
    lost("agent.poll_failed")(e);
    await Bun.sleep(5_000);
  }
}
