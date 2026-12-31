/**
 * Standing orders: what the user told Mirza to do from now on, without a message each time.
 * The model only proposes one; it starts after the user's own tap. This file decides what is
 * due, once per order and file, and at most DAILY times a day; mirza-bot asks for it (POST /due)
 * and starts each run as a turn of its own, with a fresh grant for the user who made the order.
 */
import { createHash } from "node:crypto";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Bot } from "./bot.ts";
import type { Source } from "./library.ts";
import { writeWhole } from "./session.ts";

export const DAILY = 10; // runs of one user in one day, all orders together; the rest waits for the next day
const MAX_ORDERS = 10;
const HOUR_MS = 60 * 60_000;
const CONFIRM_MS = HOUR_MS;
const LOST_MS = 10 * 60_000; // given to the bot but never started, or never ended: something was restarted in between
const FILE_MS = 48 * HOUR_MS; // after many files at once the rest is not made up for all week
const TRIES = 3;
export const OFF = "switched_off";
const FILES: Record<string, string> = { any: "پرونده‌ی", recording: "ضبط", document: "سند", link: "لینک" };
const DAYS = ["یکشنبه", "دوشنبه", "سه‌شنبه", "چهارشنبه", "پنجشنبه", "جمعه", "شنبه"]; // 0 = Sunday
const fa = (n: number) => n.toLocaleString("fa-IR");

export type Trigger = { type: "new_file"; kind: string; min_minutes?: number } | { type: "time"; at: string; days?: number[] };
interface Run { id: string; at: string; file?: string; title?: string; state: "given" | "running" | "done" | "skipped" | "failed"; tries: number; /** Times given out since it last began. */ given?: number; again?: boolean; reason?: string; /** The order names a length and this file's is not known. */ unsure?: boolean }
export interface Order {
  id: string; at: string; on: Trigger; task: string; place: "app" | "chat";
  /** Signed by the bot, from the message that made the order: names who pays. Only the bot can renew it. */
  grant: string;
  state: "asked" | "on" | "off" | "declined"; since?: string; why?: string; told: boolean; said?: string; runs: Run[];
  /** An order that was off and is asked for again: this one takes its place after the yes. */
  replaces?: string;
}
/** One run for the bot to start. */
export interface Due { run: string; order: string; grant: string; place: "app" | "chat"; task: string; title?: string }

/** The day and the time of day in Tehran. */
function tehran(at: number) {
  const [day, time] = new Intl.DateTimeFormat("sv-SE", { dateStyle: "short", timeStyle: "short", timeZone: "Asia/Tehran" }).format(at).split(" ") as [string, string];
  return { day, time, weekday: new Date(`${day}T12:00:00Z`).getUTCDay() };
}

export function whenText(on: Trigger): string {
  if (on.type === "new_file") return `هر ${FILES[on.kind]} تازه${on.min_minutes ? `، از ${fa(on.min_minutes)} دقیقه به بالا` : ""}`;
  const [h, m] = on.at.split(":").map(Number) as [number, number];
  return `${on.days?.length ? on.days.map((d) => DAYS[d]).join("، ") : "هر روز"}، ساعت ${fa(h)}${m ? `:${fa(m).padStart(2, "۰")}` : ""}`;
}

export class Standing {
  private orders: Order[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  replyTo?: string;
  /** Set while an order itself runs, with the file it is about: nobody is there to notice what it changes. */
  running: { file?: string } | null = null;
  constructor(private file: string, private filesSince: (after: Date) => Promise<Source[]>, private bot: Pick<Bot, "confirm" | "grant">, private now = () => Date.now()) {}

  async open(): Promise<void> {
    const f = Bun.file(this.file);
    if (!(await f.exists())) return;
    this.orders = await f.json();
    // Cut off half-way: it may have paid for something, so it is not run again by itself.
    for (const r of this.orders.flatMap((o) => o.runs)) if (r.state === "running") Object.assign(r, { state: "failed", again: false, reason: "interrupted" });
  }
  private save(): Promise<void> { return writeWhole(this.file, this.orders); }
  /** Changes run one after another, so a file is never given out twice. */
  private one<T>(go: () => Promise<T>): Promise<T> {
    const run = this.queue.then(go);
    this.queue = run.catch(() => undefined);
    return run;
  }

  tool(): AgentTool<any> {
    return {
      name: "standing_order",
      label: "order",
      description: "What you do by yourself from now on, for each new file or at a time of day («هر جلسه‌ی تازه را صورت‌جلسه کن», «هر شب کارهای امروز را بگو»). add, and start for a stopped one, ask the user with buttons by themselves.",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["add", "list", "stop", "start"] },
          id: { type: "string", description: "For stop and start, from list" },
          task: { type: "string", description: "For add: the work itself, complete and clear without this chat, in the user's language, with the format wanted. If only some files are meant (a subject, a person), say which" },
          when: { type: "string", enum: ["new_file", "time"] },
          kind: { type: "string", enum: Object.keys(FILES), description: "new_file: which files; a meeting or lesson is a recording" },
          min_minutes: { type: "integer", minimum: 1, description: "new_file: only longer recordings; 5 for meetings, unless the user says" },
          at: { type: "string", description: "time: HH:MM in Tehran" },
          days: { type: "array", items: { type: "integer", minimum: 0, maximum: 6 }, description: "time: only these days, 0 = Sunday, 6 = Saturday" },
          place: { type: "string", enum: ["here", "bot", "app"], description: "Where results go; here unless the user says" },
        },
        required: ["action"],
      },
      executionMode: "sequential",
      execute: async (_id, a: any) => ({ content: [{ type: "text", text: await this.change(a) }], details: {} }),
    };
  }

  private async change(a: any): Promise<string> {
    if (a.action === "list") return JSON.stringify(this.list().map(({ id, when, task, state, why }) => ({ id, when, task, state, why })));
    if (this.running) throw new Error("not while a standing order runs");
    if (a.action === "stop") return (await this.set(a.id, false)) ? "stopped" : "no order with this id; use list";
    if (a.action === "start") {
      const off = this.orders.find((o) => o.id === a.id && o.state === "off");
      return off ? this.propose({ on: off.on, task: off.task, place: off.place, replaces: off.id }) : "no stopped order with this id; use list";
    }
    const task = a.task?.trim();
    if (!task || task.length > 1_000) throw new Error("give the task, at most 1000 characters");
    const at = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(a.at ?? "");
    if (a.when === "time" && !at) throw new Error("give the time as HH:MM");
    if (this.orders.filter((o) => o.state === "on").length >= MAX_ORDERS) throw new Error(`at most ${MAX_ORDERS} orders; one must be stopped first`);
    const on: Trigger = a.when === "time"
      ? { type: "time", at: `${at![1]!.padStart(2, "0")}:${at![2]}`, ...(a.days?.length && { days: [...new Set<number>(a.days)] }) }
      : { type: "new_file", kind: a.kind in FILES ? a.kind : "any", ...(a.min_minutes && a.kind === "recording" && { min_minutes: a.min_minutes }) };
    const here = this.replyTo?.startsWith("app") ? "app" : "chat";
    return this.propose({ on, task, place: a.place === "bot" ? "chat" : a.place === "app" ? "app" : here });
  }

  /** Repeated cost, so only the user's own tap starts it. */
  private async propose(o: Pick<Order, "on" | "task" | "place" | "replaces">): Promise<string> {
    const order: Order = { ...o, id: `s${this.orders.length + 1}`, at: new Date(this.now()).toISOString(), grant: this.bot.grant, state: "asked", told: false, runs: [] };
    await this.one(async () => { this.orders.push(order); await this.save(); });
    await this.bot.confirm(`${whenText(order.on)}، از این به بعد خودم این کار را بکنم؟\n«${order.task}»\n\nنتیجه ${order.place === "app" ? "در برنامه" : "در بات"} می‌آید. هر بار از سکه‌های همین حساب کم می‌شود؛ همه‌ی دستورها با هم حداکثر ${fa(DAILY)} بار در روز.`, order.id, this.replyTo);
    return "waiting: the user was just asked with yes/no buttons; do not ask again and do not say it is on";
  }

  /** The user's tap. A second tap gets the same words and changes nothing. */
  answer(id: string, yes: boolean): Promise<string> {
    return this.one(async () => {
      const o = this.orders.find((x) => x.id === id);
      if (!o || o.state !== "asked") return o?.said ?? "این درخواست قبلا جواب گرفته است.";
      const old = this.now() - Date.parse(o.at) > CONFIRM_MS;
      o.state = yes && !old ? "on" : "declined";
      if (o.state === "on") {
        o.since = new Date(this.now()).toISOString();
        // Its place is taken, also when the switch turned it on in between; the ids of the others stay.
        const before = this.orders.find((x) => x.id === o.replaces && (x.state === "on" || x.state === "off"));
        if (before) this.close(before, "declined");
      }
      o.said = old ? "این درخواست قدیمی شده. اگر هنوز می‌خواهی، دوباره بگو." : yes ? `روشن شد: ${whenText(o.on)}.\n«${o.task}»` : "باشد، نکردم.";
      await this.save();
      return o.said;
    });
  }

  /** The user's own switch. */
  set(id: string, on: boolean): Promise<boolean> {
    return this.one(async () => {
      const o = this.orders.find((x) => x.id === id && (x.state === "on" || x.state === "off"));
      if (!o) return false;
      if (on && o.state === "off") {
        // Files that came while it was off are not made up for, also when only the coins had
        // run out: many at once is a cost the user did not agree to. They can ask for them.
        o.since = new Date(this.now()).toISOString();
        delete o.why;
      }
      if (on) o.state = "on"; else this.close(o, "off");
      await this.save();
      return true;
    });
  }
  /** Runs that wait in line end with their order; one that already works is let finish. */
  private close(o: Order, state: "off" | "declined"): void {
    o.state = state;
    for (const r of o.runs) if (r.state === "given") Object.assign(r, { state: "skipped", reason: OFF });
  }

  list() {
    return this.orders.filter((o) => o.state === "on" || o.state === "off").map((o) => {
      const last = o.runs.at(-1);
      return { id: o.id, when: whenText(o.on), task: o.task, place: o.place, state: o.state, why: o.why ?? null, runs: o.runs.filter((r) => r.state === "done").length, last: last ? { at: last.at, title: last.title ?? null, state: last.state, reason: last.reason ?? null } : null };
    });
  }

  private ofToday(r: Run): boolean { return !!r.at && tehran(Date.parse(r.at)).day === tehran(this.now()).day; }
  /** Runs all orders together may still start today. */
  get left(): number { return Math.max(0, DAILY - this.orders.flatMap((o) => o.runs).filter((r) => this.ofToday(r)).length); }

  /** What must be done now. Each is given out once; the bot starts it. */
  due(): Promise<Due[]> {
    return this.one(async () => {
      const now = this.now(), today = tehran(now), out: Due[] = [];
      const all = this.orders.flatMap((o) => o.runs);
      let ended = false;
      for (const r of all) {
        if (now - Date.parse(r.at) <= LOST_MS || !(r.state === "running" || (r.state === "given" && (r.given ?? 0) >= TRIES))) continue;
        // One that the bot never starts must not hold up the others for good.
        Object.assign(r, { state: "failed", again: false, reason: r.state === "running" ? "interrupted" : "not_started" });
        ended = true;
      }
      if (ended) await this.save();
      // One at a time: the user's own messages wait in the same line.
      if (all.some((r) => r.state === "running" || (r.state === "given" && now - Date.parse(r.at) <= LOST_MS))) return out;
      const timely = (o: Order) => o.on.type === "time" && (!o.on.days || o.on.days.includes(today.weekday));
      // Many files must not take the place of the evening report.
      const kept = this.orders.filter((o) => o.state === "on" && timely(o) && !o.runs.some((r) => this.ofToday(r))).length;
      let left = this.left;
      const give = (o: Order, r: Run) => {
        if (out.length || (!this.ofToday(r) && left-- <= 0)) return; // one of an earlier day counts again, today
        Object.assign(r, { state: "given", at: new Date(now).toISOString(), again: false, given: (r.given ?? 0) + 1 });
        out.push({ run: r.id, order: o.id, grant: o.grant, place: o.place, task: o.task, title: r.title });
      };
      const active = this.orders.filter((x) => x.state === "on");
      for (const o of [...active.filter((x) => x.on.type === "time"), ...active.filter((x) => x.on.type !== "time")]) {
        for (const r of o.runs) {
          const age = now - Date.parse(r.at);
          if ((r.state === "given" && age > LOST_MS) || (r.state === "failed" && r.again && age > LOST_MS * r.tries)) give(o, r);
        }
        const fresh = (key: string, more: Partial<Run>) => {
          const id = createHash("sha256").update(`${this.file}|${o.id}|${key}`).digest("hex").slice(0, 32);
          if (out.length || left - (o.on.type === "time" ? 0 : kept) <= 0 || o.runs.some((r) => r.id === id)) return;
          const r: Run = { id, at: "", state: "given", tries: 0, ...more };
          o.runs.push(r);
          give(o, r);
        };
        if (o.on.type === "time") {
          const since = tehran(Date.parse(o.since!)), { at } = o.on;
          if (timely(o) && today.time >= at && `${since.day} ${since.time}` < `${today.day} ${at}`) fresh(today.day, {});
          continue;
        }
        const { kind, min_minutes } = o.on;
        // A file whose text is not ready yet is looked at again next time. One recording in nine has no known length: the model looks.
        for (const f of await this.filesSince(new Date(Math.max(Date.parse(o.since!), now - FILE_MS))))
          if (f.state === "text_ready" && (kind === "any" || f.kind === kind) && (f.minutes ?? Infinity) >= (min_minutes ?? 0)) fresh(f.id, { file: f.id, title: f.title, ...(min_minutes && f.minutes === undefined && { unsure: true }) });
      }
      if (out.length) await this.save();
      return out;
    });
  }

  /** The words of a run for the model; without them, why there is nothing to do: switched off meanwhile, or done before. */
  begin(run: string): Promise<{ text: string; file?: string } | { text: null; reason?: string }> {
    return this.one(async () => {
      const { o, r } = this.find(run);
      // A failed one may be asked again by the user, also while the order is off.
      if (!o || !r || !(r.state === "failed" || (r.state === "given" && o.state === "on"))) return { text: null, reason: r?.reason === OFF ? OFF : undefined };
      // From now, not from when it was given out: it may have waited behind the user's own messages.
      Object.assign(r, { state: "running", at: new Date(this.now()).toISOString(), tries: r.tries + 1, given: 0, reason: undefined });
      await this.save();
      const least = r.unsure && o.on.type === "new_file" ? ` Its length is not known and the order is for ${o.on.min_minutes} minutes or more: a text shorter than about ${o.on.min_minutes! * 500} characters is too short.` : "";
      const file = r.file && `\n[The new file: ${r.file} "${(r.title ?? "").replace(/[\s"[\]]+/g, " ").slice(0, 80)}".${least} If it is clearly not a file this order means, do nothing and answer only NOTHING.]`;
      const text = `[Standing order ${o.id}. The user is not here now: do the whole work, ask nothing, and end with one or two sentences on what you did.]\n${o.task}${file ?? ""}`;
      return { text, file: r.file };
    });
  }

  /** How a run ended. Returns whether it will be tried again by itself. */
  end(run: string, how: { ok: boolean; acted: boolean; skipped?: boolean; reason?: string }): Promise<boolean> {
    return this.one(async () => {
      const { o, r } = this.find(run);
      if (!o || !r) return false;
      const broke = /_402$/.test(how.reason ?? "");
      r.state = how.ok ? (how.skipped ? "skipped" : "done") : "failed";
      r.reason = broke ? "no_credit" : how.reason;
      // Something half done may be paid for already, so only an untouched run is repeated.
      r.again = !how.ok && !how.acted && !broke && r.tries < TRIES;
      if (broke) Object.assign(o, { state: "off", why: "no_credit" }); // one notice, not one for every new file
      await this.save();
      return r.again;
    });
  }
  /** What an order asked for could not be paid: the notice was given, so there must not be one for every new file. */
  broke(run: string): Promise<void> {
    return this.one(async () => {
      const { o } = this.find(run);
      if (o?.state !== "on") return;
      Object.assign(o, { state: "off", why: "no_credit" });
      await this.save();
    });
  }
  private find(run: string) {
    const o = this.orders.find((x) => x.runs.some((r) => r.id === run));
    return { o, r: o?.runs.find((r) => r.id === run) };
  }

  /** What the user's taps did since the last turn. */
  news(): { text: string; seen: () => Promise<void> } {
    const fresh = this.orders.filter((o) => o.state !== "asked" && !o.told);
    return {
      text: fresh.length ? `[Standing orders since last message: ${fresh.map((o) => `${o.id} ${o.state === "declined" ? "declined by the user" : o.state}`).join("; ")}]\n` : "",
      seen: async () => { if (fresh.length) await this.one(async () => { for (const o of fresh) o.told = true; await this.save(); }); },
    };
  }
}
