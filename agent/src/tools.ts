import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Library } from "./library.ts";
import type { Outputs } from "./outputs.ts";

const str = (description: string) => ({ type: "string", description });
const text = (value: unknown) => ({
  content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value) }],
  details: {},
});

/** Models get Persian dates wrong when they convert them, so code does it. */
export function withPersianDate<T extends { date: string }>(row: T): T & { persian_date: string } {
  const at = new Date(row.date.length === 10 ? `${row.date}T12:00:00Z` : row.date);
  const part = Object.fromEntries(
    new Intl.DateTimeFormat("fa-IR", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Tehran" })
      .formatToParts(at).map((p) => [p.type, p.value]),
  );
  return { ...row, persian_date: `${part.weekday} ${part.day} ${part.month} ${part.year}` };
}

/** Short descriptions on purpose: they are sent on every request. */
export function agentTools(lib: Library, outputs: Outputs): AgentTool<any>[] {
  return [
    {
      name: "library_list",
      label: "list",
      description: "List the user's saved files (voices, videos, documents, links), newest first. For 'latest', 'yesterday', 'how many'.",
      parameters: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["recording", "document", "link", "output"], description: "output = things you made" },
          after: str("ISO date, inclusive"),
          before: str("ISO date, exclusive"),
        },
      },
      execute: async (_id, a: any) => text((a.kind === "output" ? outputs.list(15) : await lib.list({ ...a, limit: 15 })).map(withPersianDate)),
    },
    {
      name: "library_search",
      label: "search",
      description: "Find passages by words in the text of all the user's files. Use the key words of the subject, not a sentence.",
      parameters: { type: "object", properties: { query: str("Key words") }, required: ["query"] },
      execute: async (_id, a: any) => text((await lib.search(a.query, 6)).map(withPersianDate)),
    },
    {
      name: "library_read",
      label: "read",
      description: "Read the text of a file or output from an offset.",
      parameters: {
        type: "object",
        properties: { id: str("File or output id"), offset: { type: "integer", minimum: 0 } },
        required: ["id"],
      },
      execute: async (_id, a: any) => {
        const at = a.offset ?? 0;
        const made = await outputs.read(a.id);
        const page = made ? { source: made.source, text: made.text.slice(at, at + 12_000), total: made.text.length } : await lib.read(a.id, at, 12_000);
        if (!page) throw new Error("no file with this id");
        const end = at + page.text.length;
        return text({ ...page, source: withPersianDate(page.source), next_offset: end < page.total ? end : null });
      },
    },
    {
      name: "chat_history",
      label: "history",
      description: "Search older messages of this chat that are no longer in view.",
      parameters: { type: "object", properties: { query: str("Key words") }, required: ["query"] },
      execute: async (_id, a: any) => text((await lib.history(a.query, 8)).map(withPersianDate)),
    },
    outputs.tool(),
  ];
}
