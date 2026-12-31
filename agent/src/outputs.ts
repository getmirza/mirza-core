/**
 * Everything the agent can make. One tool, many kinds, so the list of tools
 * stays short in every request. The tool checks and queues; the work runs in
 * the background, is kept on disk, and is sent to the chat when ready.
 */
import { mkdir, rename, rm } from "node:fs/promises";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { BotError, paying, payWith } from "./bot.ts";
import type { Library, Source } from "./library.ts";
import { EngineError, type EngineFile, type TaskRef, type Toolkit } from "./toolkit.ts";

/** Kinds written by an engine prompt: kind -> [prompt, Persian name]. */
const WRITTEN = {
  summary: ["summarize", "خلاصه"], notes: ["structure", "جزوه"], minutes: ["minutes", "صورت‌جلسه"], quiz: ["quiz", "آزمون"],
  outline: ["outline", "سرفصل‌ها"], highlights: ["highlights", "لحظه‌های مهم"], translation: ["translate", "ترجمه"],
} as const;
const MEDIA = { voice: "خوانش", subtitles: "زیرنویس", audio: "صدا", subtitled_video: "ویدئوی زیرنویس‌دار", highlight_clip: "کلیپ لحظه‌های مهم" } as const;
export const KINDS = [...Object.keys(WRITTEN), "as_is", ...Object.keys(MEDIA)] as Kind[];
export type Kind = keyof typeof WRITTEN | keyof typeof MEDIA | "as_is";
const FORMATS = ["chat", "pdf", "docx", "markdown"] as const;
type Format = (typeof FORMATS)[number];
const LANGUAGES: Record<string, string> = { fa: "Persian", en: "English", ar: "Arabic", tr: "Turkish", de: "German", fr: "French", es: "Spanish", ru: "Russian" };

/** The bot's name of each kind, so its result gets the right buttons. */
const ACTION: Partial<Record<Kind, string>> = { summary: "summarize", notes: "structure", translation: "translate", minutes: "minutes", quiz: "quiz", outline: "outline", highlights: "highlights" };
const EXT: Record<string, string> = { markdown: "md", voice: "mp3", audio: "mp3", subtitles: "srt", subtitled_video: "mp4", highlight_clip: "mp4" };
const CHAT_CHARS = 8_000; // longer text goes out as a PDF
const LONG_VOICE_CHARS = 6_000; // about 4 paid speech requests: ask first
const CONFIRM_MS = 60 * 60_000;
const SEND_MS = 6 * 60 * 60_000;
const KEEP_MS = 60 * 24 * 60 * 60_000;
const MAX_WAITING = 12;
const PARALLEL = 3;
const MAX_PER_RUN = 2; // of a standing order: nobody is there to stop it
const MAX_PER_MESSAGE = 5; // a file or a loop must not spend the user's coins on its own
/** Work that may be charged again if repeated: after a restart the user is told instead. */
const PAID_ONCE = new Set<Kind>(["voice", "subtitled_video", "highlight_clip"]);

export interface Job {
  id: string; at: string; key: string; textKey: string; trace: string; kind: Kind; format: Format; language?: string;
  source: string; title: string; name: string; task?: TaskRef; replyTo?: string;
  state: "confirm" | "queued" | "working" | "sending" | "done" | "failed" | "declined";
  engineTask?: string; submitted?: boolean; hasText?: boolean; reason?: string; told: boolean; /** The run of a standing order that asked for it. */ run?: string; message?: string; reused?: boolean; amount?: number; said?: string; /** Who pays. */ grant?: string; pruned?: boolean;
}
interface Ask { source?: string; kind: Kind; format?: Format; language?: string; text?: string; title?: string; again?: boolean }
/** A text that is a result: the bot keeps it, with its buttons. */
export interface Shown { title: string; action?: string; task?: string }
/** Each call returns the id of the message it sent. */
export interface Delivery {
  text(markdown: string, replyTo?: string, result?: Shown): Promise<string>;
  file(bytes: Uint8Array, name: string, kind: "document" | "voice" | "video", caption: string, replyTo?: string): Promise<string>;
  confirm(question: string, jobId: string, replyTo?: string): Promise<string>;
}

const REASONS: Record<string, string> = {
  insufficient_quota: "سکه‌ی حسابت برای این کار کافی نیست.", rate_limited: "درخواست‌ها در این ساعت زیاد شده. کمی بعد دوباره بگو.",
  no_timestamps: "این فایل زمان‌بندی ندارد و زیرنویسش ساخته نمی‌شود.", not_video: "این فایل تصویر ندارد.", no_moments: "لحظه‌ی مهم زمان‌داری در این فایل پیدا نشد.",
  too_large: "فایل برای فرستادن در تلگرام خیلی بزرگ است.", source_too_large: "فایل اصلی برای این کار خیلی بزرگ است.", source_too_long: "فایل اصلی برای این کار خیلی طولانی است.",
  too_long: "فایل اصلی برای این کار خیلی طولانی است.", unsupported_language: "این زبان پشتیبانی نمی‌شود.", not_completed: "متن این فایل هنوز آماده نیست. کمی بعد دوباره بگو.", unsupported_source: "این کار برای این نوع فایل ممکن نیست.",
  not_allowed: "این امکان برای حساب تو باز نیست.", interrupted: "کار وسط راه قطع شد. اگر هنوز می‌خواهی، دوباره بگو.", timeout: "ساختنش بیش از حد طول کشید.",
};
export const label = (k: Kind): string => (k in WRITTEN ? WRITTEN[k as keyof typeof WRITTEN][1] : k === "as_is" ? "متن" : MEDIA[k as keyof typeof MEDIA]);

/** Messages of the Qalam app are named app…; a messenger numbers its own. */
export const isApp = (message?: string): boolean => !!message?.startsWith("app");

export class Outputs {
  private jobs: Job[] = [];
  private running = 0;
  private waiting: Job[] = [];
  private saving: Promise<unknown> = Promise.resolve();
  private asking: Promise<unknown> = Promise.resolve();
  /** Set by the chat for the turn that is running; turns of one user never overlap. */
  turn: { run?: string; trace: string; replyTo?: string; lastAnswer: string; text?: string; started?: number; app?: boolean; forwarded?: boolean; reply?: boolean } = { trace: "", lastAnswer: "" };

  /** Told when an output of a standing order could not be paid. */
  onBroke?: (run: string) => Promise<void>;

  constructor(private dir: string, private actor: string, private version: string, private lib: Library, private engines: Toolkit, private out: Delivery, private retryMs = 1_000) {}

  private get file() { return `${this.dir}/${this.actor}.jobs.json`; }
  private made(id: string) { return `${this.dir}/${this.actor}.out/${id}.bin`; }
  private textFile(id: string) { return `${this.dir}/${this.actor}.out/${id}.md`; }

  /** Load the jobs and finish what a restart cut off. */
  async open(): Promise<void> {
    await mkdir(`${this.dir}/${this.actor}.out`, { recursive: true });
    if (await Bun.file(this.file).exists()) this.jobs = await Bun.file(this.file).json();
    // Old texts and files leave the disk; the row stays, because ids count the rows.
    for (const j of this.jobs) {
      if (!["done", "failed", "declined"].includes(j.state) || Date.now() - Date.parse(j.at) < KEEP_MS || j.pruned) continue;
      await Promise.all([this.textFile(j.id), this.textFile(`${j.id}.src`), this.made(j.id)].map((f) => rm(f, { force: true })));
      Object.assign(j, { hasText: false, pruned: true });
    }
    for (const j of this.jobs.filter((x) => ["queued", "working", "sending"].includes(x.state))) {
      const kept = j.state === "sending" && (await Bun.file(this.made(j.id)).exists());
      const unsure = j.state !== "queued" && !kept && (PAID_ONCE.has(j.kind) || (j.submitted && !j.engineTask && !j.hasText));
      if (unsure) void this.fail(j, "interrupted", Date.now());
      else this.enqueue(j);
    }
  }

  private save(): Promise<void> {
    const run = this.saving.then(async () => {
      await Bun.write(`${this.file}.tmp`, JSON.stringify(this.jobs));
      await rename(`${this.file}.tmp`, this.file);
    });
    this.saving = run.catch(() => undefined);
    return run;
  }

  // --- what the agent can see

  list(limit: number): Source[] {
    return this.jobs.filter((j) => j.state === "done").slice(-limit).reverse()
      .map((j) => ({ id: j.id, title: `${label(j.kind)}: ${j.title}`, kind: "output", date: j.at, state: j.hasText ? "text_ready" : "file_only" }));
  }

  async read(id: string): Promise<{ source: Source; text: string } | null> {
    const j = this.jobs.find((x) => x.id === id && x.hasText);
    return j ? { source: { id, title: `${label(j.kind)}: ${j.title}`, kind: "output", date: j.at, state: "text_ready" }, text: await Bun.file(this.textFile(id)).text() } : null;
  }

  /** The file an output was made from. */
  madeFrom(id: string): string | undefined { const s = this.jobs.find((j) => j.id === id)?.source; return s?.startsWith("text:") ? undefined : s; }

  /** True for a message this agent delivered itself. */
  sent(message: string): boolean { return this.jobs.some((j) => j.message === message); }
  /** What is being made for the app, for its page. */
  making(): { id: string; label: string; title: string }[] {
    return this.jobs.filter((j) => ["queued", "working", "sending"].includes(j.state) && isApp(j.replyTo)).map((j) => ({ id: j.id, label: label(j.kind), title: j.title }));
  }
  busy(): boolean { return this.running > 0 || this.waiting.length > 0; }

  /** What finished since the last turn, for the next user message. Call told() once the agent has answered. */
  news(): { text: string; ids: string[] } {
    const fresh = this.jobs.filter((j) => !j.told && ["done", "failed", "declined"].includes(j.state));
    if (!fresh.length) return { text: "", ids: [] };
    return { ids: fresh.map((j) => j.id), text: `[Outputs since last message: ${fresh.map((j) => `${j.id} ${j.kind} of "${j.title}" ${j.state === "done" ? "delivered" : `${j.state}${j.reason ? ` (${j.reason})` : ""}`}`).join("; ")}]\n` };
  }
  async told(ids: string[]): Promise<void> {
    if (!ids.length) return;
    for (const j of this.jobs) if (ids.includes(j.id)) j.told = true;
    await this.save();
  }

  tool(): AgentTool<any> {
    return {
      name: "make_output",
      label: "make",
      description: "Make something from a file and send it to the chat by itself when ready. Use for PDF/Word files, whole-file notes, minutes, quiz, outline, highlights, translation, summary of a long file, voice, subtitles, video. One call per source and kind: two files are two calls, each with its file id. Never write a quiz, minutes or notes of a file yourself.",
      parameters: {
        type: "object",
        properties: {
          source: { type: "string", description: "File id, output id, last_answer (your very last reply; for an earlier answer give its words in text) or this_message (text the user pasted now)" },
          kind: { type: "string", enum: KINDS, description: "as_is = the text unchanged (full transcript, or only a format change)" },
          format: { type: "string", enum: FORMATS, description: "For text kinds, only if the user named one" },
          language: { type: "string", enum: Object.keys(LANGUAGES), description: "Only if the user named one" },
          text: { type: "string", description: "Instead of source: Markdown you write for a file, or words to read aloud" },
          title: { type: "string", description: "Name of the file: with text, last_answer or this_message, or when the user wants another name for a made file (send it again so)" },
          again: { type: "boolean", description: "Only if the user wants it remade" },
        },
        required: ["kind"],
      },
      execute: async (_id, a: any) => {
        const r = await this.request(a);
        return { content: [{ type: "text", text: JSON.stringify(r) }], details: {} };
      },
    };
  }

  // --- a request

  /** One at a time: the agent may ask for several outputs at once, and ids and duplicate checks must not race. */
  request(a: Ask): Promise<object> {
    const run = this.asking.then(() => this.ask(a));
    this.asking = run.catch(() => undefined);
    return run;
  }

  private async ask(a: Ask): Promise<object> {
    const said: Record<string, string | undefined> = { last_answer: this.turn.lastAnswer, this_message: this.turn.text };
    const own = a.text?.trim() || (a.source && said[a.source]) || "";
    if (!own && (!a.source || a.source in said)) throw new Error("give a source id or text");
    let source = a.source ?? "", title = a.title?.trim() || "متن", minutes: number | undefined, text = own;
    let task: TaskRef | undefined;
    if (own) source = `text:${Bun.hash(own).toString(36)}`;
    else {
      const got = (await this.read(source)) ?? (await this.lib.read(source, 0, Infinity));
      const meta = got?.source ?? (await this.lib.find(source));
      if (!meta) throw new Error("no file with this id; use library_list or library_search");
      text = got?.text ?? "";
      title = a.title?.trim() || (this.jobs.find((j) => j.id === source)?.title ?? meta.title);
      minutes = meta.minutes;
      task = await this.lib.task(source);
    }
    const { kind } = a;
    if (kind in MEDIA && kind !== "voice") {
      if (!task) throw new Error("this source has no sound or video; only recordings and video links can do this");
      if ((kind === "highlight_clip" || kind === "subtitled_video") && task.type !== "transcribe") throw new Error("not possible for YouTube links; offer the subtitles file instead");
      if (minutes && minutes > (kind === "subtitled_video" ? 60 : 180) && kind !== "subtitles" && kind !== "audio") throw new Error(`source is too long for this (${minutes} minutes)`);
    } else if (!text.trim()) throw new Error("this file has no text yet");

    const language = kind === "translation" ? a.language ?? otherLanguage(text) : a.language;
    const long = kind === "notes" || kind === "minutes" || (kind === "as_is" && text.length > CHAT_CHARS);
    const textKey = `${source}|${kind}|${language ?? ""}`;
    const renamed = a.title && !own ? this.jobs.findLast((j) => j.id === source || j.textKey === textKey)?.format : undefined; // another name, same format
    const format: Format = kind in MEDIA ? "markdown" : a.format ?? renamed ?? (long ? "pdf" : "chat");
    const key = `${textKey}|${format}`;
    const active = this.jobs.find((j) => j.key === key && ["confirm", "queued", "working", "sending"].includes(j.state) && !this.expired(j));
    if (active) {
      // Asked again from the other place (app or messenger): it goes where it was asked last, and so do its buttons.
      if (isApp(active.replyTo) !== isApp(this.turn.replyTo)) {
        active.replyTo = this.turn.replyTo;
        await this.save();
        if (active.state === "confirm") await this.out.confirm(this.question(active), active.id, active.replyTo);
      }
      return { id: active.id, status: active.state === "confirm" ? "still waiting for the user's tap on the yes/no buttons" : "already being made" };
    }
    if (this.jobs.filter((j) => ["queued", "working", "sending"].includes(j.state)).length >= MAX_WAITING) throw new Error("too many outputs are being made; tell the user to wait for them");

    const most = this.turn.run ? MAX_PER_RUN : MAX_PER_MESSAGE;
    if ((this.turn.started ?? 0) >= most) throw new Error(`at most ${most} outputs per message; tell the user which ones are left`);
    this.turn.started = (this.turn.started ?? 0) + 1;

    // Made and paid for, only not delivered: send that one.
    const unsent = a.again ? undefined : this.jobs.findLast((j) => j.key === key && j.state === "failed" && j.reason === "send_failed");
    if (unsent && (await Bun.file(this.made(unsent.id)).exists())) {
      Object.assign(unsent, { state: "queued", reason: undefined, told: false, at: new Date().toISOString(), trace: this.turn.trace, replyTo: this.turn.replyTo, grant: paying.getStore() });
      await this.save();
      this.enqueue(unsent);
      return { id: unsent.id, status: "it was ready; being sent now" };
    }

    const id = `o${this.jobs.length + 1}`;
    const ready = a.again ? undefined : this.jobs.findLast((j) => j.textKey === textKey && j.hasText && kind in WRITTEN); // also when only its delivery failed: it is paid for
    const job: Job = {
      id, at: new Date().toISOString(), key, textKey, trace: this.turn.trace, kind, format, language, source, title, task, replyTo: this.turn.replyTo, run: this.turn.run,
      name: `${label(kind)} - ${title}`.replace(/[\\/:*?"<>|\n\r]+/g, " ").slice(0, 80).trim(), state: "queued", told: false, grant: paying.getStore(),
    };
    // Text that is known now is saved now, so the job does not depend on the source later.
    if (ready) { await Bun.write(this.textFile(id), Bun.file(this.textFile(ready.id))); job.hasText = job.reused = true; }
    else if (kind === "as_is" || kind === "voice") { await Bun.write(this.textFile(id), text); job.hasText = true; }
    else if (own) await Bun.write(this.textFile(`${id}.src`), own);
    const ask = kind === "subtitled_video" || kind === "highlight_clip" || (kind === "voice" && text.length > LONG_VOICE_CHARS);
    if (ask) job.state = "confirm";
    this.jobs.push(job);
    await this.save();
    if (ask) {
      try { await this.out.confirm(this.question(job), id, job.replyTo); }
      catch { job.state = "failed"; job.reason = "send_failed"; await this.save(); throw new Error("could not ask the user"); }
      return { id, status: "waiting: the user was just asked with yes/no buttons; do not ask again" };
    }
    this.enqueue(job);
    return { id, status: "started; it is sent by itself when ready. Tell the user in a few words, do not say it is done" };
  }

  private question(j: Job) { return `«${label(j.kind)}» از «${j.title}» ساخته شود؟ کار سنگینی است و از سکه‌هایت کم می‌شود.`; }
  private expired(j: Job) { return j.state === "confirm" && Date.now() - Date.parse(j.at) > CONFIRM_MS; }

  /** The user's tap. Returns the text that replaces the question; a second tap (the first answer got lost) gets the same text and does nothing. */
  async answer(id: string, yes: boolean): Promise<string> {
    const j = this.jobs.find((x) => x.id === id);
    if (!j || j.state !== "confirm") return j?.said ?? "این درخواست قبلا جواب گرفته است.";
    const old = this.expired(j), go = yes && !old;
    j.state = go ? "queued" : "declined";
    j.said = old ? "این درخواست قدیمی شده. اگر هنوز می‌خواهی، دوباره بگو." : go ? `در حال ساخت «${label(j.kind)}»؛ آماده که شد همین‌جا می‌فرستم.` : "باشد، نساختم.";
    await this.save();
    if (go) this.enqueue(j);
    return j.said;
  }

  // --- the work

  private enqueue(j: Job) { this.waiting.push(j); this.pump(); }
  private pump() {
    while (this.running < PARALLEL && this.waiting.length) {
      const j = this.waiting.shift()!;
      this.running++;
      void payWith(j.grant, () => this.run(j)).catch((e) => console.error(JSON.stringify({ event: "agent.output_lost", id: j.id, reason: (e as Error).name }))).finally(() => { this.running--; this.pump(); });
    }
  }
  /** Resolves when nothing is being made (tests). */
  async idle(): Promise<void> { while (this.running || this.waiting.length) await Bun.sleep(5); await this.saving; }

  private async run(j: Job): Promise<void> {
    const started = Date.now();
    try {
      j.state = "working";
      await this.save();
      const kept = Bun.file(this.made(j.id));
      const made = (await kept.exists()) ? { bytes: await kept.bytes(), amount: 0 } : j.kind in MEDIA ? await this.makeMedia(j) : await this.makeText(j);
      if (made && made.bytes.length > 49_000_000) throw new EngineError("too_large");
      if (made) { await Bun.write(`${this.made(j.id)}.tmp`, made.bytes); await rename(`${this.made(j.id)}.tmp`, this.made(j.id)); } // a restart here resends it instead of paying again
      j.state = "sending";
      await this.save();
      await this.send(j, made);
      j.state = "done";
      await this.save();
      await rm(this.made(j.id), { force: true });
      this.log(j, started);
    } catch (e) {
      await this.fail(j, e instanceof EngineError ? e.code : "internal", started);
    }
  }

  private async written(j: Job, kind: keyof typeof WRITTEN): Promise<string> {
    if (!j.engineTask) {
      const text = (await this.read(j.source))?.text ?? (await this.lib.read(j.source, 0, Infinity))?.text ?? (j.source.startsWith("text:") ? await Bun.file(this.textFile(`${j.id}.src`)).text() : "");
      if (!text) throw new EngineError("no_text");
      j.submitted = true;
      await this.save();
      j.engineTask = await this.engines.startText(WRITTEN[kind][0], text, LANGUAGES[j.language ?? ""] ?? "auto", j.task?.uid, j.trace);
      await this.save();
    }
    const r = await this.engines.waitText(j.engineTask, j.trace);
    j.amount = (j.amount ?? 0) + r.amount;
    return r.text;
  }

  private async makeText(j: Job): Promise<EngineFile | null> {
    if (!j.hasText) {
      await Bun.write(this.textFile(j.id), await this.written(j, j.kind as keyof typeof WRITTEN));
      j.hasText = true;
      await this.save();
    }
    const text = await Bun.file(this.textFile(j.id)).text();
    if (j.format === "chat" && text.length > CHAT_CHARS) j.format = "pdf";
    if (j.format === "chat") return null;
    if (j.format === "markdown") return { bytes: new TextEncoder().encode(text), amount: 0 };
    return this.engines.document(text, j.title, j.format, j.trace);
  }

  private async makeMedia(j: Job): Promise<EngineFile> {
    const e = this.engines, task = j.task!;
    let made: EngineFile;
    if (j.kind === "voice") made = await e.speech(await Bun.file(this.textFile(j.id)).text(), j.trace, `${this.dir}/${this.actor}.out/voice`);
    else if (j.kind === "subtitles") made = await e.subtitles(task, j.language, j.trace);
    else if (j.kind === "audio") made = await e.audio(task, j.trace);
    else if (j.kind === "subtitled_video") made = await e.subtitledVideo(task, j.language, j.trace);
    else {
      const ready = this.jobs.findLast((x) => x.source === j.source && (x.kind === "highlights" || x.kind === "highlight_clip") && x.hasText);
      const text = ready ? await Bun.file(this.textFile(ready.id)).text() : await this.written(j, "highlights");
      await Bun.write(this.textFile(j.id), text);
      j.hasText = true;
      await this.save();
      made = await e.clip(task, text, j.trace);
    }
    j.amount = (j.amount ?? 0) + made.amount;
    return made;
  }

  private async send(j: Job, made: EngineFile | null): Promise<void> {
    const caption = `${label(j.kind)}: ${j.title}`;
    await this.deliver(async () => {
      j.message = made
        ? await this.out.file(made.bytes, `${j.name}.${EXT[j.kind] ?? EXT[j.format] ?? j.format}`, j.kind === "voice" ? "voice" : EXT[j.kind] === "mp4" ? "video" : "document", caption, j.replyTo)
        : await this.out.text(await Bun.file(this.textFile(j.id)).text(), j.replyTo, { title: j.name, action: ACTION[j.kind], task: j.task?.uid });
    });
  }
  private async deliver(go: () => Promise<unknown>): Promise<void> {
    for (let i = 0, until = Date.now() + SEND_MS; ; i++) {
      try { await go(); return; } catch (e) {
        // While the bot is away the paid result waits for it; other failures are of this message.
        const away = e instanceof BotError && e.away && Date.now() < until;
        if (i >= 2 && !away) throw new EngineError("send_failed");
        await Bun.sleep(this.retryMs * Math.min(4 ** i, 30));
      }
    }
  }

  private async fail(j: Job, reason: string, started: number): Promise<void> {
    j.state = "failed";
    j.reason = reason;
    await this.save().catch(() => undefined);
    if (reason !== "send_failed") await rm(this.made(j.id), { force: true });
    this.log(j, started);
    if (j.run && reason === "insufficient_quota") await this.onBroke?.(j.run).catch(() => undefined);
    // If Telegram is down too, news() tells the agent, which tells the user in the next turn.
    await this.deliver(() => this.out.text(`«${label(j.kind)}» از «${j.title}» ${reason === "send_failed" ? "ساخته شد ولی فرستاده نشد؛ دوباره بگو تا بفرستم." : `ساخته نشد. ${REASONS[reason] ?? "مشکل از سمت ما بود؛ کمی بعد دوباره بگو."}`}`, j.replyTo)).catch(() => undefined);
  }

  /** Counts and kinds only: no title, no text. */
  private log(j: Job, started: number) {
    console.log(JSON.stringify({
      at: new Date().toISOString(), event: "agent.output", trace: j.trace, actor: this.actor, surface: isApp(j.replyTo) ? "app" : "bot", version: this.version, job: j.id, kind: j.kind, format: j.kind in MEDIA ? EXT[j.kind] : j.format,
      language: j.language, status: j.state === "done" ? "ok" : "failed", reason: j.reason, reused: !!j.reused, engine_task: j.engineTask, amount: j.amount ?? 0, ms: Date.now() - started, since_request_ms: Date.now() - Date.parse(j.at),
    }));
  }
}

/** Persian text is translated to English, anything else to Persian (same rule as mirza-bot). */
export function otherLanguage(text: string): string {
  const s = text.slice(0, 8_000);
  return (s.match(/[\u0600-\u06FF]/g)?.length ?? 0) >= (s.match(/[A-Za-z]/g)?.length ?? 0) ? "en" : "fa";
}
