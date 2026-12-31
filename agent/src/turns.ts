/** One answer per message: after a restart the bot hands a message in again, and it must not be worked on or paid twice. */
import type { Turn } from "./chat.ts";
import { writeWhole } from "./session.ts";

const KEPT = 30;
interface Row { key: string; at: string; turn?: Turn }
const INTERRUPTED: Turn = { text: "", status: "failed", acted: true, reason: "interrupted", tools: [] };

export class Turns {
  private rows?: Promise<Row[]>;
  private running = new Map<string, Promise<Turn>>();
  private saving: Promise<unknown> = Promise.resolve();
  constructor(private file: string) {}

  /** Runs `go`, or gives what it gave before. A failure is given again once only, so the user can still ask for it anew. */
  once(message: string, text: string, go: () => Promise<Turn>): Promise<Turn> {
    if (!message) return go();
    const key = `${message}|${Bun.hash(text).toString(36)}`; // an edited message is another one
    const now = this.running.get(key) ?? this.first(key, go).finally(() => this.running.delete(key));
    this.running.set(key, now);
    return now;
  }

  private async first(key: string, go: () => Promise<Turn>): Promise<Turn> {
    const rows = await (this.rows ??= this.load());
    const drop = () => { const i = rows.findIndex((r) => r.key === key); if (i >= 0) rows.splice(i, 1); return this.save(rows); };
    const old = rows.find((r) => r.key === key);
    if (old) {
      if (old.turn?.status !== "ok") await drop();
      console.log(JSON.stringify({ at: new Date().toISOString(), event: "agent.turn_repeated", status: old.turn?.status ?? "interrupted" }));
      return old.turn ?? INTERRUPTED;
    }
    const row: Row = { key, at: new Date().toISOString() };
    rows.push(row);
    rows.splice(0, rows.length - KEPT);
    await this.save(rows);
    let turn: Turn;
    try { turn = await go(); } catch (e) { await drop().catch(() => undefined); throw e; }
    // Nothing was done: the old path answers, or the user tries again.
    if (turn.status === "ok" || turn.acted) { row.turn = turn; await this.save(rows).catch(() => undefined); } else await drop().catch(() => undefined);
    return turn;
  }

  private async load(): Promise<Row[]> {
    const f = Bun.file(this.file);
    return (await f.exists()) ? await f.json().catch(() => []) : [];
  }
  private save(rows: Row[]): Promise<void> {
    const run = this.saving.then(() => writeWhole(this.file, rows));
    this.saving = run.catch(() => undefined);
    return run;
  }
}
