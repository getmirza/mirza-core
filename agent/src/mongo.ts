/**
 * PROTOTYPE ONLY: reads ai-toolkit's collections directly, find() only.
 * Production must go through the library API with an on-behalf user id.
 */
import { MongoClient } from "mongodb";
import { pieces, rank, words, type Library, type Piece, type Source } from "./library.ts";
import type { SessionStore } from "./session.ts";

const JOBS: Record<string, string> = { transcribe: "TranscribeTask", ocr: "OcrTask", youtube: "YoutubeTranscriptTask", webpage: "WebpageTask" };
const REFRESH_MS = 60_000;

export async function mongoLibrary(uri: string, userId: string, chatId: string, session: SessionStore): Promise<Library> {
  const client = await new MongoClient(uri, { readPreference: "secondaryPreferred" }).connect();
  const db = client.db("ai-toolkit");
  const bot = client.db("mirza-bot");
  type Task = { type: "transcribe" | "youtube"; uid: string };
  let cache: { at: number; sources: Source[]; tasks: Map<string, Task>; texts: Map<string, string>; index: Piece[] } | null = null;

  const build = async () => {
    const rows = await db.collection("library_sources").find({ user_id: userId, is_deleted: { $ne: true } }).sort({ created_at: -1 }).toArray();
    const texts = new Map<string, string>();
    for (const [kind, name] of Object.entries(JOBS)) {
      const refs = new Map<string, string>();
      for (const r of rows) for (const t of r.task_refs ?? []) if (t.kind === kind) refs.set(t.uid, r.uid);
      const jobs = db.collection(name).find({ uid: { $in: [...refs.keys()] }, user_id: userId, is_deleted: { $ne: true } }, { projection: { uid: 1, result: 1 } });
      for await (const j of jobs) if (typeof j.result === "string" && j.result) texts.set(refs.get(j.uid)!, j.result);
    }
    const sources = rows.map((r): Source => ({
      id: r.uid, title: r.title || "بدون عنوان", kind: r.kind, date: new Date(r.created_at).toISOString(),
      ...(r.duration_ms ? { minutes: Math.round(r.duration_ms / 60_000) } : {}),
      state: texts.has(r.uid) ? "text_ready" : r.state === "text_ready" ? "no_text" : r.state,
    }));
    const tasks = new Map<string, Task>();
    for (const r of rows) for (const t of r.task_refs ?? []) if (t.kind === "transcribe" || t.kind === "youtube") tasks.set(r.uid, { type: t.kind, uid: t.uid });
    return { at: Date.now(), sources, tasks, texts, index: sources.flatMap((s) => (texts.has(s.id) ? pieces(s, texts.get(s.id)!) : [])) };
  };
  const data = async () => (cache && Date.now() - cache.at < REFRESH_MS ? cache : (cache = await build()));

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
    history: async (q, n) => {
      const old = await bot.collection("Message").find({ platform: "telegram", platform_chat_id: chatId }, { projection: { created_at: 1, role: 1, content: 1 } }).sort({ created_at: -1 }).limit(3000).toArray();
      const rows = [
        ...(await session.all()),
        ...old.map((m) => ({ date: new Date(m.created_at).toISOString(), role: String(m.role), text: String(m.content ?? "") })),
      ];
      const terms = words(q);
      return rows
        .map((r) => ({ r, hits: terms.filter((t) => words(r.text).some((w) => w.startsWith(t))).length }))
        .filter((x) => x.hits)
        .sort((a, b) => b.hits - a.hits || b.r.date.localeCompare(a.r.date))
        .slice(0, n)
        .map(({ r }) => ({ ...r, text: r.text.slice(0, 500) }));
    },
  };
}

export async function ownerOf(uri: string, telegramId: string): Promise<string> {
  const client = await new MongoClient(uri).connect();
  try {
    const u = await client.db("mirza-bot").collection("BotUser").findOne({ platform: "telegram", telegram_user_id: telegramId });
    if (!u?.usso_user_id) throw new Error("owner has no Mirza account");
    return u.usso_user_id;
  } finally { await client.close(); }
}
