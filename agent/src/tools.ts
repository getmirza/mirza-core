import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Library } from "./library.ts";
import type { Bot } from "./bot.ts";
import type { Outputs } from "./outputs.ts";
import type { Shelf } from "./shelf.ts";

const str = (description: string) => ({ type: "string", description });
const text = (value: unknown) => ({
  content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value) }],
  details: {},
});

/** Models get Persian dates wrong when they convert them, so code does it. */
export function withPersianDate<T extends { date: string }>(row: T): T & { persian_date: string } {
  const at = new Date(row.date.length === 10 ? `${row.date}T12:00:00Z` : row.date);
  const part = Object.fromEntries(
    new Intl.DateTimeFormat("fa-IR", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Tehran" })
      .formatToParts(at).map((p) => [p.type, p.value]),
  );
  return { ...row, persian_date: `${part.weekday} ${part.day} ${part.month} ${part.year}` };
}

/** Screens the bot itself draws: our name -> the bot's name. */
const SCREENS: Record<string, string> = {
  balance: "balance", prices: "pricing", buy_coins: "purchase_link", team: "team", invite_friends: "invite_friends",
  settings: "show_settings", saved_notes: "list_notes", help: "help", version: "version", merge_files: "merge_files",
};
const CHANGES = ["set_language", "set_voice_engine", "save_note", "remember", "forget"];

export interface Hands { lib: Library; outputs: Outputs; shelf: Shelf; bot: Pick<Bot, "action" | "search">; model: string }

function botTool({ lib, outputs, shelf, bot }: Hands): AgentTool<any> {
  return {
    name: "bot",
    label: "bot",
    description: "Open one of the bot's own screens for the user (balance, prices, buy_coins, team, invite_friends, settings, saved_notes, help, version, merge_files = pick files and join them into one), or change something: set_language (fa, en), set_voice_engine (standard, economy), save_note (source, value = title), remember (value = a lasting fact or preference the user stated), forget (value = its number, or all).",
    parameters: {
      type: "object",
      properties: { action: { type: "string", enum: [...Object.keys(SCREENS), ...CHANGES] }, value: str("See above"), source: str("save_note: file id, output id or last_answer") },
      required: ["action"],
    },
    execute: async (_id, { action, value = "", source = "" }: any) => {
      if (action in SCREENS) { await bot.action(SCREENS[action]!, {}); return text("shown to the user; answer with one short sentence, do not repeat what it says"); }
      if (action === "set_language") { await bot.action(action, { language: value }); return text("changed, and the user was told"); }
      if (action === "set_voice_engine") { await bot.action("set_stt_engine", { engine: value }); return text("changed, and the user was told"); }
      if (action === "remember") return text(await bot.action(action, { memory: value }));
      if (action === "forget" && value === "all") return text(await shelf.forgetAll());
      if (action === "forget") return text(await bot.action(action, { number: value }));
      const own = source === "last_answer" ? outputs.turn.lastAnswer : ((await outputs.read(source)) ?? (await lib.read(source, 0, Infinity)))?.text;
      if (!own) throw new Error("give a source that has text");
      return text(await bot.action("save_note", { text: own, title: value }));
    },
  };
}

/** Short descriptions on purpose: they are sent on every request. */
export function agentTools(hands: Hands): AgentTool<any>[] {
  const { lib, outputs, shelf, bot, model } = hands;
  return [
    {
      name: "library_list",
      label: "list",
      description: "List the user's saved files (voices, videos, documents, links), newest first. For 'latest', 'yesterday', 'how many'.",
      parameters: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["recording", "document", "link", "output"], description: "output = only things you made; never what the user sent" },
          after: str("ISO date, inclusive"),
          before: str("ISO date, exclusive"),
        },
      },
      execute: async (_id, a: any) => text((a.kind === "output" ? outputs.list(15) : await lib.list({ ...a, limit: 15 })).map(withPersianDate)),
    },
    {
      name: "library_search",
      label: "search",
      description: "Find files and passages by words in the title or text of all the user's files. Use the key words of the subject, not a sentence.",
      parameters: { type: "object", properties: { query: str("Key words") }, required: ["query"] },
      execute: async (_id, a: any) => text((await lib.search(a.query, 6)).map(withPersianDate)),
    },
    {
      name: "library_read",
      label: "read",
      description: "Read the text of a file or output from an offset.",
      parameters: {
        type: "object",
        properties: { id: str("File or output id"), offset: { type: "integer", minimum: 0 } },
        required: ["id"],
      },
      execute: async (_id, a: any) => {
        const at = a.offset ?? 0;
        const made = await outputs.read(a.id);
        const page = made ? { source: made.source, text: made.text.slice(at, at + 12_000), total: made.text.length } : await lib.read(a.id, at, 12_000);
        if (!page) throw new Error("no file with this id");
        const end = at + page.text.length;
        return text({ ...page, source: withPersianDate(page.source), next_offset: end < page.total ? end : null });
      },
    },
    {
      name: "chat_history",
      label: "history",
      description: "Search older messages of this chat that are no longer in view.",
      parameters: { type: "object", properties: { query: str("Key words") }, required: ["query"] },
      execute: async (_id, a: any) => text((await lib.history(a.query, 8)).map(withPersianDate)),
    },
    {
      name: "web_search",
      label: "web",
      description: "Look something up on the internet: news, prices, or facts that change. Never for the user's own files.",
      parameters: { type: "object", properties: { question: str("A full question") }, required: ["question"] },
      execute: async (_id, a: any) => text(await bot.search(a.question, model)),
    },
    outputs.tool(),
    shelf.tool(),
    botTool(hands),
  ];
}
