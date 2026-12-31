/**
 * The user's library, read straight from ai-toolkit's collections, find() only:
 * search needs every text at once, which the library API cannot give yet.
 * Every query names the user. Changes go through the API (bot.ts).
 */
import type { MongoClient } from "mongodb";
import { DOC, pieces, placeMoments, rank, words, type Library, type Piece, type Source } from "./library.ts";
import type { SessionStore } from "./session.ts";

const JOBS: Record<string, string> = { transcribe: "TranscribeTask", ocr: "OcrTask", youtube: "YoutubeTranscriptTask", webpage: "WebpageTask" };
const REFRESH_MS = 60_000;
const UNTITLED = "بدون عنوان";
/** Word, Excel and text files are read inside the bot, so the engine's library never heard of them. */
const OWN_DOCUMENT = { source_type: "document", mime_type: { $ne: null }, content: { $ne: "" }, "meta_data.task_uid": null };

/** Files that came after a moment, oldest first, without their texts: asked every minute for standing orders. */
export async function filesSince(client: MongoClient, userId: string, after: Date): Promise<Source[]> {
  const live = { user_id: userId, created_at: { $gte: after }, is_deleted: { $ne: true } };
  const rows = await client.db("ai-toolkit").collection("library_sources").find(live, { projection: { uid: 1, title: 1, kind: 1, state: 1, duration_ms: 1, created_at: 1 } }).sort({ created_at: 1 }).toArray();
  const own = (await Promise.all((process.env.BOT_DBS ?? "mirza-bot").split(",").map((name) => client.db(name).collection("Artifact")
    .find({ ...live, ...OWN_DOCUMENT }, { projection: { uid: 1, base_name: 1, original_name: 1, created_at: 1 } }).toArray()))).flat();
  return [
    ...rows.map((r): Source => ({ id: r.uid, title: r.title || UNTITLED, kind: r.kind, date: new Date(r.created_at).toISOString(), ...(r.duration_ms && { minutes: Math.round(r.duration_ms / 60_000) }), state: r.state })),
    ...own.map((a): Source => ({ id: `${DOC}${a.uid}`, title: a.base_name || a.original_name || UNTITLED, kind: "document", date: new Date(a.created_at).toISOString(), state: "text_ready" })),
  ].sort((a, b) => a.date.localeCompare(b.date));
}

export function mongoLibrary(client: MongoClient, userId: string, platform: string, chatId: string, session: SessionStore): Library {
  const db = client.db("ai-toolkit");
  // The first is this bot's own; the test bot also reads the main bot's, so the chat before it is known.
  const bots = (process.env.BOT_DBS ?? "mirza-bot").split(",").map((name) => client.db(name));
  type Task = { type: "transcribe" | "youtube"; uid: string };
  interface Data { sources: Source[]; tasks: Map<string, Task>; texts: Map<string, string>; index: Piece[] }
  let cache: { at: number; data: Promise<Data> } | null = null;

  const build = async (): Promise<Data> => {
    const rows = await db.collection("library_sources").find({ user_id: userId, is_deleted: { $ne: true } }).sort({ created_at: -1 }).toArray();
    const texts = new Map<string, string>();
    for (const [kind, name] of Object.entries(JOBS)) {
      const refs = new Map<string, string>();
      for (const r of rows) for (const t of r.task_refs ?? []) if (t.kind === kind) refs.set(t.uid, r.uid);
      const jobs = db.collection(name).find({ uid: { $in: [...refs.keys()] }, user_id: userId, is_deleted: { $ne: true } }, { projection: { uid: 1, result: 1 } });
      for await (const j of jobs) if (typeof j.result === "string" && j.result) texts.set(refs.get(j.uid)!, j.result);
    }
    const sources = rows.map((r): Source => ({
      id: r.uid, title: r.title || UNTITLED, kind: r.kind, date: new Date(r.created_at).toISOString(),
      ...(r.duration_ms ? { minutes: Math.round(r.duration_ms / 60_000) } : {}),
      state: texts.has(r.uid) ? "text_ready" : r.state === "text_ready" ? "no_text" : r.state,
    }));
    for (const bot of bots) {
      const own = bot.collection("Artifact").find({ user_id: userId, ...OWN_DOCUMENT, is_deleted: { $ne: true } }, { projection: { uid: 1, content: 1, base_name: 1, original_name: 1, created_at: 1 } });
      for await (const a of own) {
        const id = `${DOC}${a.uid}`;
        texts.set(id, a.content);
        sources.push({ id, title: a.base_name || a.original_name || UNTITLED, kind: "document", file_type: /\.(\w{1,5})$/.exec(a.original_name ?? "")?.[1], date: new Date(a.created_at).toISOString(), state: "text_ready" });
      }
    }
    sources.sort((a, b) => b.date.localeCompare(a.date));
    const tasks = new Map<string, Task>();
    for (const r of rows) for (const t of r.task_refs ?? []) if (t.kind === "transcribe" || t.kind === "youtube") tasks.set(r.uid, { type: t.kind, uid: t.uid });
    return { sources, tasks, texts, index: sources.flatMap((s) => pieces(s, texts.get(s.id) ?? "")) /* a file without text is still found by its title */ };
  };
  // Tools that run side by side share one reading of the library.
  const data = (): Promise<Data> => {
    if (cache && Date.now() - cache.at < REFRESH_MS) return cache.data;
    const mine = (cache = { at: Date.now(), data: build() });
    mine.data.catch(() => { if (cache === mine) cache = null; });
    return mine.data;
  };

  return {
    list: async ({ kind, after, before, limit }) =>
      (await data()).sources.filter((s) => (!kind || s.kind === kind) && (!after || s.date >= after) && (!before || s.date < before)).slice(0, limit),
    search: async (q, n) => rank((await data()).index, q, n),
    read: async (id, offset, chars) => {
      const d = await data();
      const source = d.sources.find((s) => s.id === id);
      const text = d.texts.get(id);
      return source && text !== undefined ? { source, text: text.slice(offset, offset + chars), total: text.length } : null;
    },
    find: async (id) => (await data()).sources.find((s) => s.id === id) ?? null,
    task: async (id) => (await data()).tasks.get(id),
    moments: async (id) => {
      const d = await data(), task = d.tasks.get(id), text = d.texts.get(id);
      if (task?.type !== "transcribe" || !text) return [];
      const job = await db.collection("TranscribeTask").findOne({ uid: task.uid, user_id: userId }, { projection: { "segments.start": 1, "segments.text": 1 } });
      return placeMoments(text, job?.segments ?? []);
    },
    file: async (id) => id,
    byTask: async (uid) => [...(await data()).tasks].find(([, t]) => t.uid === uid)?.[0],
    refresh: () => { cache = null; },
    history: async (q, n) => {
      const old = (await Promise.all(bots.map((bot) => bot.collection("Message").find({ platform, platform_chat_id: chatId, user_id: userId }, { projection: { created_at: 1, role: 1, content: 1 } }).sort({ created_at: -1 }).limit(3000).toArray()))).flat();
      const rows = [
        ...(await session.all()),
        ...old.map((m) => ({ date: new Date(m.created_at).toISOString(), role: String(m.role), text: String(m.content ?? "") })),
      ];
      const terms = words(q);
      const seen = new Set<string>(); // the bot and the session both keep new messages
      return rows
        .filter((r) => !seen.has(r.text) && seen.add(r.text))
        .map((r) => ({ r, hits: terms.filter((t) => words(r.text).some((w) => w.startsWith(t))).length }))
        .filter((x) => x.hits)
        .sort((a, b) => b.hits - a.hits || b.r.date.localeCompare(a.r.date))
        .slice(0, n)
        .map(({ r }) => ({ ...r, text: r.text.slice(0, 500) }));
    },
  };
}
