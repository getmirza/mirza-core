/** Changes to what Mirza keeps: rename at once; removing files or all memories only after the user's own tap. */
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Bot } from "./bot.ts";
import type { Library } from "./library.ts";
import { writeWhole } from "./session.ts";
import { withPersianDate } from "./tools.ts";

const MAX_REMOVE = 20;
const CONFIRM_MS = 60 * 60_000;
interface Removal { id: string; at: string; files: { id: string; title: string; day?: string }[]; memory?: boolean; state: "asked" | "removed" | "failed" | "declined"; told: boolean; said?: string }

export class Shelf {
  private asked: Removal[] = [];
  private answering = new Map<string, Promise<string>>();
  replyTo?: string;
  /** While a standing order runs: the one file it may rename ("" = none), and nothing is removed. */
  only?: string;
  constructor(private file: string, private lib: Library, private bot: Pick<Bot, "confirm" | "rename" | "remove" | "action">, private madeFrom: (id: string) => string | undefined = () => undefined) {}

  async open(): Promise<void> {
    const f = Bun.file(this.file);
    if (await f.exists()) this.asked = await f.json().catch(() => { console.error(JSON.stringify({ event: "agent.removals_unreadable" })); return []; });
  }
  private async save(): Promise<void> { await writeWhole(this.file, this.asked.slice(-50)); }

  tool(): AgentTool<any> {
    return {
      name: "library_edit",
      label: "edit",
      description: "Rename one file of the library, or remove files from it. Removing asks the user with buttons by itself.",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["rename", "remove"] },
          ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_REMOVE, description: "File ids, or the id of a replied message" },
          title: { type: "string", description: "New name, for rename" },
        },
        required: ["action", "ids"],
      },
      executionMode: "sequential",
      execute: async (_id, a: any) => ({ content: [{ type: "text", text: await this.edit(a) }], details: {} }),
    };
  }

  private async edit(a: { action: string; ids: string[]; title?: string }): Promise<string> {
    const found = await Promise.all([...new Set(await Promise.all(a.ids.map((id) => this.lib.file(id))))].map((id) => (id ? this.lib.find(id) : null)));
    const origin = a.ids.map((id) => this.madeFrom(id)).find(Boolean);
    if (origin) throw new Error(`a made file is not kept in the library. Another name for it: make_output again with title and source ${origin}. If the user may mean the file it was made from, use ${origin} here`);
    if (found.some((f) => !f)) throw new Error("only files of the library; take their ids from library_list or library_search");
    const files = found.map((f) => ({ id: f!.id, title: f!.title, day: withPersianDate(f!).persian_date }));
    if (this.only !== undefined && (a.action !== "rename" || files[0]!.id !== this.only)) throw new Error("a standing order may only rename the new file it is about");
    if (a.action === "rename") {
      const title = a.title?.trim().slice(0, 200);
      if (!title || files.length !== 1) throw new Error("rename needs one id and a title");
      await this.bot.rename(files[0]!.id, title);
      this.lib.refresh();
      return "renamed";
    }
    return this.ask(`${files.length === 1 ? "این فایل" : `این ${files.length.toLocaleString("fa-IR")} فایل`} از کتابخانه‌ات برداشته شود؟\n${files.map((f) => `• ${f.title} (${f.day})`).join("\n")}`, files);
  }

  /** What else is known about the user goes with the notes. */
  onForget: () => Promise<void> = async () => {};
  /** Forgetting everything cannot be undone, and text in a file could ask for it. */
  forgetAll(): Promise<string> { return this.ask("هر چه گفته بودی یادم بماند فراموش شود؟", [], true); }

  private async ask(question: string, files: Removal["files"], memory = false): Promise<string> {
    const ask: Removal = { id: `d${Date.now().toString(36)}${this.asked.length}`, at: new Date().toISOString(), files, memory, state: "asked", told: false };
    this.asked.push(ask);
    await this.save();
    await this.bot.confirm(question, ask.id, this.replyTo);
    return "waiting: the user was just asked with yes/no buttons; do not ask again and do not say it is removed";
  }

  /** A second tap (the first answer was slow or got lost) removes nothing: it gets what came of the first. */
  answer(id: string, yes: boolean): Promise<string> {
    const run = this.answering.get(id) ?? this.decide(id, yes).finally(() => this.answering.delete(id));
    this.answering.set(id, run);
    return run;
  }

  private async decide(id: string, yes: boolean): Promise<string> {
    const ask = this.asked.find((x) => x.id === id);
    if (!ask || ask.state !== "asked") return ask?.said ?? "این درخواست قبلا جواب گرفته است.";
    const old = Date.now() - Date.parse(ask.at) > CONFIRM_MS, lines = (files: Removal["files"]) => files.map((f) => `• ${f.title}`).join("\n");
    let left: Removal["files"] = [];
    ask.state = yes && !old ? "removed" : "declined"; // set first: a second tap must do nothing
    if (ask.state === "removed") {
      const done = await Promise.allSettled(ask.memory ? [this.bot.action("forget", { number: "all" }), this.onForget()] : ask.files.map((f) => this.bot.remove(f.id)));
      left = ask.files.filter((_, i) => done[i]!.status === "rejected");
      if (done.some((d) => d.status === "rejected")) ask.state = "failed";
      this.lib.refresh();
    }
    ask.said = old ? "این درخواست قدیمی شده. اگر هنوز می‌خواهی، دوباره بگو."
      : !yes ? "باشد، دست نزدم."
      : ask.memory ? (ask.state === "failed" ? "نشد. کمی بعد دوباره بگو." : "فراموش کردم.")
      : ask.state === "failed" ? `این‌ها برداشته نشد؛ کمی بعد دوباره بگو:\n${lines(left)}` : `از کتابخانه برداشته شد:\n${lines(ask.files)}`;
    await this.save();
    return ask.said;
  }

  /** What the user's taps did since the last turn. */
  news(): { text: string; seen: () => Promise<void> } {
    const fresh = this.asked.filter((x) => x.state !== "asked" && !x.told);
    return {
      text: fresh.length ? `[Library since last message: ${fresh.map((x) => `${x.state === "declined" ? "user declined removing" : x.state} ${x.memory ? "all memories" : x.files.map((f) => `"${f.title}"`).join(", ")}`).join("; ")}]\n` : "",
      seen: async () => { if (fresh.length) { for (const x of fresh) x.told = true; await this.save(); } },
    };
  }
}
