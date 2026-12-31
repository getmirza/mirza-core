/** The agent as a service for the Mirza bot: POST /turn, /answer, /talks, /jobs, /order, /due. Docker network only. */
import { createHash, timingSafeEqual } from "node:crypto";
import { mkdir, readdir } from "node:fs/promises";
import { MongoClient } from "mongodb";
import { chatModels } from "./agent.ts";
import { SPECS } from "./bench.ts";
import { Bot } from "./bot.ts";
import { Chat, VERSION, type Message } from "./chat.ts";
import { withMessages } from "./library.ts";
import { filesSince, mongoLibrary } from "./mongo.ts";
import { Outputs } from "./outputs.ts";
import { SessionStore, writeWhole } from "./session.ts";
import { Shelf } from "./shelf.ts";
import { DAILY, Standing, type Due } from "./standing.ts";
import { Wants } from "./wants.ts";
import { Skills } from "./skills.ts";
import { Talks } from "./talks.ts";
import { Turns } from "./turns.ts";
import { Toolkit } from "./toolkit.ts";

const IDLE_MS = 10 * 60_000;
const ORDERS = ".orders.json";
const need = (k: string) => process.env[k] || (() => { throw new Error(`${k} is not set`); })();
const key = Buffer.from(`Bearer ${need("AGENT_CORE_KEY")}`);
const botUrl = need("BOT_URL");
const dir = process.env.DATA_DIR ?? "data";
const model = process.env.AGENT_MODEL ?? "mirza-chat";
const mongo = await new MongoClient(need("MONGO_URI"), { readPreference: "primaryPreferred" }).connect();
const models = chatModels(`${botUrl}/llm`, "UNUSED", SPECS); // each call carries the user's grant as its key

const skills = new Skills(process.env.SKILLS_DIR ?? "skills"); // the same for everyone

/** One private chat of one user. */
interface Who { user_id: string; platform: string; chat_id: string }
interface Person { bot: Bot; chat: Chat; outputs: Outputs; shelf: Shelf; standing: Standing; wants: Wants; said: Turns; used: number; turns: number }
const people = new Map<string, Promise<Person>>();
const actorOf = (w: Who) => createHash("sha256").update(`${w.user_id}|${w.platform}|${w.chat_id}`).digest("hex").slice(0, 12);

async function open(who: Who, grant: string): Promise<Person> {
  const actor = actorOf(who);
  const bot = new Bot(botUrl, grant), store = new SessionStore(dir, actor);
  const lib = withMessages(mongoLibrary(mongo, who.user_id, who.platform, who.chat_id, store), (id) => bot.message(id));
  const outputs = new Outputs(dir, actor, VERSION, lib, new Toolkit(botUrl, bot.auth), bot);
  const shelf = new Shelf(`${dir}/${actor}.removals.json`, lib, bot, (id) => outputs.madeFrom(id));
  const standing = new Standing(`${dir}/${actor}${ORDERS}`, (after) => filesSince(mongo, who.user_id, after), bot);
  const wants = new Wants(`${dir}/${actor}.wants.json`);
  shelf.onForget = () => wants.forget();
  outputs.onBroke = (run) => standing.broke(run);
  await Promise.all([outputs.open(), shelf.open(), standing.open(), wants.open()]);
  return { bot, said: new Turns(`${dir}/${actor}.turns.json`), outputs, shelf, standing, wants, used: Date.now(), turns: 0, chat: new Chat(models, { lib, outputs, shelf, standing, wants, talks: new Talks(store), skills, bot, model }, store, actor, () => bot.grant) };
}

/** The grant is kept, so a job cut by a restart can still be finished and delivered. */
async function person(who: Who, grant?: string, turning = false): Promise<Person> {
  const actor = actorOf(who), file = `${dir}/${actor}.user.json`;
  if (grant) await writeWhole(file, { user_id: who.user_id, platform: who.platform, chat_id: who.chat_id, grant });
  else grant = (await Bun.file(file).json()).grant as string;
  let p = people.get(actor);
  if (!p) {
    p = open(who, grant);
    people.set(actor, p);
    p.catch(() => people.delete(actor));
  }
  const got = await p;
  // Only a message's grant can open bot screens; a tap in the middle of its turn must not replace it.
  if (!got.turns || turning) got.bot.grant = grant;
  got.used = Date.now();
  return got;
}

const log = (event: string, more: object) => console.log(JSON.stringify({ at: new Date().toISOString(), event, version: VERSION, ...more }));

async function turn(b: Who & Message & { grant: string }, trace?: string): Promise<object> {
  const p = await person(b, b.grant, true);
  p.turns++;
  try { return await (b.run ? p.chat.say({ ...b, trace }) : p.said.once(b.message_id, b.text, () => p.chat.say({ ...b, trace }))); } finally { p.turns--; p.used = Date.now(); }
}

async function answer(b: Who & { id: string; yes: boolean; grant: string }): Promise<object> {
  const p = await person(b, b.grant);
  return { text: await (b.id.startsWith("d") ? p.shelf : b.id.startsWith("s") ? p.standing : p.outputs).answer(b.id, b.yes) };
}

async function talks(b: Who & { action: "new" | "open" | "list"; id?: string; grant: string }): Promise<object> {
  return (await person(b, b.grant)).chat.talk(b.action, b.id);
}

/** What happens now for one user, for a page that shows it. */
async function state(who: Who): Promise<object> {
  // Nobody's texts are loaded just for this; a list of orders is small.
  const p = await (people.get(actorOf(who)) ?? ((await Bun.file(`${dir}/${actorOf(who)}${ORDERS}`).exists()) ? person(who) : undefined));
  return { jobs: p?.outputs.making() ?? [], now: p?.chat.now ?? null, orders: p?.standing.list() ?? [], orders_left_today: p?.standing.left ?? DAILY };
}

/** The runs of standing orders that must start now, of all users. */
async function due(): Promise<(Who & Due)[]> {
  const out: (Who & Due)[] = [];
  for (const f of await readdir(dir)) {
    if (!f.endsWith(ORDERS)) continue;
    try {
      if (!(await Bun.file(`${dir}/${f}`).json()).some((o: any) => o.state === "on")) continue;
      const { user_id, platform, chat_id } = await Bun.file(`${dir}/${f.replace(ORDERS, ".user.json")}`).json();
      const who = { user_id, platform, chat_id };
      // A look is not use: someone who is away must still leave the memory.
      for (const d of await (await (people.get(actorOf(who)) ?? person(who))).standing.due()) {
        log("agent.order_due", { actor: actorOf(who), order: d.order, run: d.run });
        out.push({ ...who, ...d });
      }
    } catch (e) { log("agent.due_failed", { reason: (e as Error).name }); } // one user's bad file stops nobody else
  }
  return out;
}

await mkdir(dir, { recursive: true });
const server = Bun.serve({
  port: Number(process.env.PORT ?? 8080),
  idleTimeout: 255,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/health") return Response.json({ ok: true, version: VERSION });
    const got = Buffer.from(req.headers.get("authorization") ?? "");
    if (got.length !== key.length || !timingSafeEqual(got, key)) return new Response(null, { status: 401 });
    try {
      if (path === "/turn") return Response.json(await turn((await req.json()) as any, req.headers.get("x-trace-id") || undefined));
      if (path === "/answer") return Response.json(await answer((await req.json()) as any));
      if (path === "/talks") return Response.json(await talks((await req.json()) as any));
      if (path === "/jobs") return Response.json(await state((await req.json()) as any));
      if (path === "/due") return Response.json({ due: await due() });
      if (path === "/order") {
        const b = (await req.json()) as Who & { id: string; on: boolean };
        const p = await person(b);
        return Response.json({ found: await p.standing.set(b.id, b.on), orders: p.standing.list() });
      }
      return new Response(null, { status: 404 });
    } catch (e) {
      log("agent.request_failed", { path, reason: (e as Error).name }); // the message could quote the user
      return new Response(null, { status: 500 });
    }
  },
});

// Users who left keep only their files; their texts leave the memory.
setInterval(async () => {
  for (const [actor, p] of people) {
    const x = await p.catch(() => null);
    if (x && !x.turns && !x.outputs.busy() && Date.now() - x.used > IDLE_MS) people.delete(actor);
  }
}, 60_000);

await skills.load();
log("agent.start", { model, port: server.port, skills: skills.names() });
// Finish what a restart cut off.
for (const f of await readdir(dir)) {
  if (!f.endsWith(".user.json")) continue;
  try {
    const jobs = Bun.file(`${dir}/${f.replace(".user.json", ".jobs.json")}`);
    if ((await jobs.exists()) && (await jobs.json()).some((j: any) => ["queued", "working", "sending"].includes(j.state)))
      await person(await Bun.file(`${dir}/${f}`).json());
  } catch (e) { log("agent.resume_failed", { reason: (e as Error).name }); } // one user's bad file stops nobody else
}
