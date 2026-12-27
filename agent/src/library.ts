/** What the agent may read about one user. Every method is already bound to that user. */
export interface Source {
  id: string;
  title: string;
  kind: string;
  date: string;
  minutes?: number;
  state: string;
}
export interface Passage {
  id: string;
  title: string;
  date: string;
  offset: number;
  text: string;
}
export interface Library {
  list(opts: { kind?: string; after?: string; before?: string; limit: number }): Promise<Source[]>;
  search(query: string, limit: number): Promise<Passage[]>;
  read(id: string, offset: number, chars: number): Promise<{ source: Source; text: string; total: number } | null>;
  /** One file's facts, also when it has no text. */
  find(id: string): Promise<Source | null>;
  /** The engine task that holds the file's sound and timings, for subtitles, audio and video. */
  task(id: string): Promise<{ type: "transcribe" | "youtube"; uid: string } | undefined>;
  history(query: string, limit: number): Promise<{ date: string; role: string; text: string }[]>;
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
