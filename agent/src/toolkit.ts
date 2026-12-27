import { mkdir, rm } from "node:fs/promises";

/** Mirza's engines (ai-toolkit) called with one user's own API key: it can only act for, and charge, that user. */
export class EngineError extends Error {
  constructor(public code: string, public status = 0) { super(code); }
}

const POLL_MS = 1_500;
const TEXT_WAIT_MS = 30 * 60_000;
const VIDEO_WAIT_MS = 45 * 60_000; // the engine cuts one video at a time, so a request may also wait its turn
const PART_CHARS = 1_500; // one speech request, as in mirza-bot listen.py
const MEDIA_TRIES = [0, 500, 1_000, 2_000, 3_000]; // a new file can answer 404 for a moment

export interface TaskRef { type: "transcribe" | "youtube"; uid: string }
export interface EngineFile { bytes: Uint8Array; amount: number }

export class Toolkit {
  constructor(private base: string, private media: string, private key: string) {}

  private async call(method: string, path: string, trace: string, body?: object, ms = 60_000): Promise<any> {
    let res: Response;
    try {
      res = await fetch(this.base + path, {
        method, signal: AbortSignal.timeout(ms), timeout: false, // Bun stops at 5 minutes otherwise
        headers: { "x-api-key": this.key, "x-trace-id": trace, "content-type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      } as RequestInit);
    } catch (e) { throw new EngineError((e as Error).name === "TimeoutError" ? "timeout" : "unreachable"); }
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new EngineError(String(data.error_code ?? data.error?.code ?? data.error ?? `http_${res.status}`).slice(0, 64), res.status);
    return data;
  }

  /** Reads are safe to repeat; a short outage must not lose a job that is already paid for. */
  private async poll(path: string, trace: string, done: (d: any) => boolean): Promise<any> {
    const until = Date.now() + TEXT_WAIT_MS;
    for (let misses = 0; Date.now() < until; await Bun.sleep(POLL_MS)) {
      try {
        const d = await this.call("GET", path, trace);
        misses = 0;
        if (done(d)) return d;
      } catch (e) {
        if (!(e instanceof EngineError) || (e.status && e.status < 500) || ++misses > 40) throw e;
      }
    }
    throw new EngineError("timeout");
  }

  async startText(prompt: string, content: string, language: string, timed: string | undefined, trace: string): Promise<string> {
    const d = await this.call("POST", `/promptic?prompt_name=${prompt}`, trace, {
      input_variables: { content, language, target_language: language },
      ...(timed ? { meta_data: { timed_source_uid: timed } } : {}),
    });
    if (!d.uid) throw new EngineError("no_task");
    return d.uid;
  }

  async waitText(uid: string, trace: string): Promise<{ text: string; amount: number }> {
    const d = await this.poll(`/promptic/${uid}`, trace, (x) => ["completed", "error", "cancelled"].includes(x.task_status));
    if (d.task_status !== "completed" || !d.result) throw new EngineError(String(d.error ?? "").includes("insufficient_quota") ? "insufficient_quota" : "engine_failed");
    return { text: d.result, amount: d.usage_amount ?? 0 };
  }

  async document(markdown: string, title: string, format: "pdf" | "docx", trace: string): Promise<EngineFile> {
    const source = await this.call("POST", "/artifacts", trace, { format: "markdown", content: markdown, title });
    const made = await this.call("POST", "/convert", trace, { artifact_id: source.uid, target_format: format }, 180_000);
    const id = String(made.storage_uri ?? "").replace(/^media:/, "");
    if (!id) throw new EngineError("no_file");
    return { bytes: await this.fetchFile(`${this.media}/f/${id}?signed_url=true`), amount: 0 };
  }

  async subtitles(task: TaskRef, language: string | undefined, trace: string): Promise<EngineFile> {
    const d = await this.call("POST", "/subtitle-exports", trace, { task_type: task.type, task_uid: task.uid, language }, 600_000);
    return { bytes: new TextEncoder().encode(d.content), amount: d.usage_amount ?? 0 };
  }

  async audio(task: TaskRef, trace: string): Promise<EngineFile> {
    const d = await this.call("POST", "/audio-exports", trace, { task_type: task.type, task_uid: task.uid }, 900_000);
    return { bytes: await this.fetchFile(d.url), amount: 0 };
  }

  async subtitledVideo(task: TaskRef, language: string | undefined, trace: string): Promise<EngineFile> {
    const d = await this.call("POST", "/subtitle-videos", trace, { task_uid: task.uid, language }, VIDEO_WAIT_MS);
    return { bytes: await this.fetchFile(d.url), amount: d.usage_amount ?? 0 };
  }

  async clip(task: TaskRef, highlights: string, trace: string): Promise<EngineFile> {
    const moments = momentTimes(highlights);
    if (!moments.length) throw new EngineError("no_moments");
    const d = await this.call("POST", "/highlight-clips", trace, { task_uid: task.uid, moments: moments.slice(0, 60) }, VIDEO_WAIT_MS);
    return { bytes: await this.fetchFile(d.url), amount: d.usage_amount ?? 0 };
  }

  /** Finished parts are kept under `dir` until the whole is done, so asking again pays only for what is missing. */
  async speech(markdown: string, trace: string, dir: string): Promise<EngineFile> {
    const parts = speechParts(speakable(markdown));
    if (!parts.length) throw new EngineError("no_text");
    const kept = `${dir}/${Bun.hash(parts.join("\n")).toString(36)}`;
    await mkdir(kept, { recursive: true });
    const made: Uint8Array[] = new Array(parts.length);
    let amount = 0, next = 0, failed = false;
    const worker = async () => {
      while (!failed && next < parts.length) {
        const i = next++;
        const part = Bun.file(`${kept}/${i}.mp3`);
        if (await part.exists()) { made[i] = await part.bytes(); continue; }
        for (let attempt = 0; !made[i]; attempt++) try {
          const { uid } = await this.call("POST", "/text-to-speech", trace, { text: parts[i], response_format: "mp3" });
          const d = await this.poll(`/text-to-speech/${uid}/result`, trace, (x) => ["completed", "error", "cancelled"].includes(x.status));
          const task = await this.call("GET", `/text-to-speech/${uid}`, trace).catch(() => ({}));
          if (d.status !== "completed" || !d.audio_base64) throw new EngineError(String(task.task_report).includes("insufficient_quota") ? "insufficient_quota" : "engine_failed");
          amount += task.usage_amount ?? 0;
          const bytes = Uint8Array.fromBase64(d.audio_base64);
          await Bun.write(part, bytes);
          made[i] = bytes;
        } catch (e) {
          // Only a task that ended in an error is free to repeat; after a timeout it may still finish and charge.
          if (attempt === 0 && e instanceof EngineError && e.code === "engine_failed") continue;
          failed = true; // parts not started yet are not made, so not charged
          throw e;
        }
      }
    };
    // Let running parts finish and be kept before reporting a failure.
    const bad = (await Promise.allSettled([worker(), worker(), worker()])).find((r) => r.status === "rejected");
    if (bad) throw (bad as PromiseRejectedResult).reason;
    await rm(kept, { recursive: true, force: true });
    return { bytes: Buffer.concat(made.map((p, i) => (i ? withoutId3(p) : p))), amount };
  }

  /** The key goes to our media service only, never to the storage address it redirects to. */
  private async fetchFile(url: string): Promise<Uint8Array> {
    let last = 0;
    for (const wait of MEDIA_TRIES) {
      await Bun.sleep(wait);
      try {
        let res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(300_000), headers: url.startsWith(`${this.media}/`) ? { "x-api-key": this.key } : {} });
        for (let hop = 0; hop < 3 && res.status >= 300 && res.status < 400; hop++)
          res = await fetch(new URL(res.headers.get("location")!, url), { redirect: "manual", signal: AbortSignal.timeout(300_000) });
        if (res.ok) return new Uint8Array(await res.arrayBuffer());
        last = res.status;
        if (last < 500 && last !== 404 && last !== 429) break;
      } catch { last = 0; }
    }
    throw new EngineError("file_unavailable", last);
  }
}

/** "- sentence (0:10 – 0:28)" lines of a key-moments text, in seconds. */
export function momentTimes(text: string): { start: number; end: number | null }[] {
  const clock = String.raw`\d{1,2}(?::\d{2}){1,2}`;
  const s = (c: string) => c.split(":").reduce((t, p) => t * 60 + Number(p), 0);
  return [...text.matchAll(new RegExp(String.raw`^[-•*]?\s*.*?\s*\((${clock})(?:\s*[–-]\s*(${clock}))?\)\s*$`, "gm"))]
    .map((m) => ({ start: s(m[1]!), end: m[2] ? s(m[2]) : null }));
}

export function speakable(markdown: string): string {
  return markdown.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/^\s*(?:[-•]|\d+[.)])\s+/gm, "").replace(/[*_`#>|]+/g, "")
    .split("\n").map((l) => l.trim()).filter(Boolean).join("\n");
}

/** Cut at line ends, then sentence ends, then words. */
export function speechParts(text: string, limit = PART_CHARS): string[] {
  const bits = text.split("\n").flatMap((l) => (l.length <= limit ? [l] : l.split(/(?<=[.!?؟؛])\s+/))).flatMap((s) => {
    const out: string[] = [];
    while (s.length > limit) {
      const at = s.lastIndexOf(" ", limit);
      out.push(s.slice(0, at > 0 ? at : limit));
      s = s.slice(at > 0 ? at : limit).trimStart();
    }
    return [...out, s];
  }).filter(Boolean);
  const parts: string[] = [];
  for (const b of bits) {
    const last = parts.at(-1);
    if (last !== undefined && last.length + b.length + 1 <= limit) parts[parts.length - 1] = `${last}\n${b}`;
    else parts.push(b);
  }
  return parts;
}

function withoutId3(mp3: Uint8Array): Uint8Array {
  if (mp3.length < 10 || String.fromCharCode(...mp3.slice(0, 3)) !== "ID3") return mp3;
  const size = [...mp3.slice(6, 10)].reduce((n, b) => (n << 7) | (b & 0x7f), 0);
  return mp3.slice(10 + size + (mp3[5]! & 0x10 ? 10 : 0));
}
