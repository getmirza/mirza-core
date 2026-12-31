/** What the agent may read about one user. Every method is already bound to that user. */
export interface Source {
  id: string;
  title: string;
  kind: string;
  date: string;
  minutes?: number;
  state: string; file_type?: string;
}
export interface Passage {
  id: string;
  title: string;
  date: string;
  offset: number;
  text: string;
  /** Where in the recording it is said, in seconds. */
  second?: number;
}
/** A place in a text and the second of the recording it is said at. */
export interface Moment { offset: number; second: number }
export interface Library {
  list(opts: { kind?: string; after?: string; before?: string; limit: number }): Promise<Source[]>;
  search(query: string, limit: number): Promise<Passage[]>;
  read(id: string, offset: number, chars: number): Promise<{ source: Source; text: string; total: number } | null>;
  /** One file's facts, also when it has no text. */
  find(id: string): Promise<Source | null>;
  /** The engine task that holds the file's sound and timings, for subtitles, audio and video. */
  task(id: string): Promise<{ type: "transcribe" | "youtube"; uid: string } | undefined>;
  /** Where the sentences of a recording are in its text, in order; empty for other files. */
  moments(id: string): Promise<Moment[]>;
  /** The library file behind any id: a message (m12) leads to the file it shows. */
  file(id: string): Promise<string | undefined>;
  /** The file an engine task belongs to. */
  byTask(uid: string): Promise<string | undefined>;
  /** Forget what is cached: the library changed. */
  refresh(): void;
  history(query: string, limit: number): Promise<{ date: string; role: string; text: string }[]>;
}

/** Ids of files the bot itself keeps start with this; the others are the engine's. */
export const DOC = "doc-";

/**
 * Finds each spoken sentence in the text, which may be laid out differently
 * (speaker names, line breaks): only letters and digits are compared.
 */
export function placeMoments(text: string, spoken: { start: number; text: string }[]): Moment[] {
  const at: number[] = [];
  let letters = "";
  for (let i = 0; i < text.length; i++) if (/[\p{L}\p{N}]/u.test(text[i]!)) { letters += text[i]; at.push(i); }
  const out: Moment[] = [];
  let from = 0;
  for (const s of spoken) {
    const start = s.text.replace(/[^\p{L}\p{N}]/gu, "").slice(0, 24);
    // Not too far ahead: the same words said much later must not swallow the rest.
    const found = start ? letters.slice(from, from + 2_000).indexOf(start) : -1;
    if (found < 0) continue;
    from += found;
    out.push({ offset: at[from]!, second: Math.floor(s.start) });
    from += start.length;
  }
  return out;
}
export const secondAt = (moments: Moment[], offset: number): number | undefined =>
  (moments.findLast((m) => m.offset <= offset) ?? moments[0])?.second;

/** Lets the ids of chat messages (m12) work wherever a file id does. */
export function withMessages(lib: Library, message: (id: string) => Promise<{ title: string; text: string; task_uid: string; file_id?: string } | null>): Library {
  const get = async (id: string) => (/^m\w+$/.test(id) ? await message(id.slice(1)) : null);
  const source = (id: string, title: string): Source => ({ id, title: title || "پیام", kind: "message", date: new Date().toISOString(), state: "text_ready" });
  const file = async (id: string) => { const m = await get(id); return m ? m.file_id || (m.task_uid ? lib.byTask(m.task_uid) : undefined) : id; };
  return {
    ...lib,
    file,
    find: async (id) => { const m = await get(id); return m ? source(id, m.title) : lib.find(id); },
    read: async (id, offset, chars) => {
      const m = await get(id);
      return m ? { source: source(id, m.title), text: m.text.slice(offset, offset + chars), total: m.text.length } : lib.read(id, offset, chars);
    },
    task: async (id) => { const f = await file(id); return f ? lib.task(f) : undefined; },
    moments: async (id) => (/^m\w+$/.test(id) ? [] : lib.moments(id)),
  };
}

/** Spell a word one way: Persian ye/kaf, no diacritics, Latin digits, half-space as space. */
export function normalise(s: string): string {
  return s
    .replace(/[يى]/g, "ی").replace(/ك/g, "ک").replace(/[أإآ]/g, "ا").replace(/ة/g, "ه")
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "").replace(/\u200c/g, " ")
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .toLowerCase();
}
export const words = (s: string): string[] =>
  (normalise(s).match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 1);

const PASSAGE = 600;

export interface Piece { source: Source; offset: number; text: string; words: string[] }

export function pieces(source: Source, text: string): Piece[] {
  const out: Piece[] = [];
  for (let at = 0; at < Math.max(text.length, 1); at += PASSAGE) {
    const part = text.slice(at, at + PASSAGE);
    out.push({ source, offset: at, text: part, words: words(`${source.title} ${part}`) });
  }
  return out;
}

/** BM25 over fixed-size passages: enough for one user's library, no index to maintain. */
export function rank(rows: Piece[], query: string, limit: number): Passage[] {
  const terms = [...new Set(words(query))];
  const df = terms.map(() => 0);
  let total = 0;
  const counts = rows.map((r) => {
    total += r.words.length;
    return terms.map((t, i) => {
      let n = 0;
      for (const w of r.words) if (w.startsWith(t)) n++;
      if (n) df[i]!++;
      return n;
    });
  });
  const avg = total / (rows.length || 1);
  return rows
    .map((r, k) => ({
      r,
      score: counts[k]!.reduce((s, n, i) => {
        const idf = Math.log(1 + (rows.length - df[i]! + 0.5) / (df[i]! + 0.5));
        return s + (idf * n * 2.2) / (n + 1.2 * (0.25 + (0.75 * r.words.length) / avg));
      }, 0),
    }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ r }) => ({ id: r.source.id, title: r.source.title, date: r.source.date, offset: r.offset, text: r.text }));
}
