import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Library } from "./library.ts";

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

/** Read-only tools. Short descriptions on purpose: they are sent on every request. */
export function libraryTools(lib: Library): AgentTool<any>[] {
  return [
    {
      name: "library_list",
      label: "list",
      description: "List the user's saved files (voices, videos, documents, links), newest first. For 'latest', 'yesterday', 'how many'.",
      parameters: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["recording", "document", "link"] },
          after: str("ISO date, inclusive"),
          before: str("ISO date, exclusive"),
        },
      },
      execute: async (_id, a: any) => text((await lib.list({ ...a, limit: 15 })).map(withPersianDate)),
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
      description: "Read one file's text from an offset. Needed before summarizing or translating a file.",
      parameters: {
        type: "object",
        properties: { id: str("File id from list or search"), offset: { type: "integer", minimum: 0 } },
        required: ["id"],
      },
      execute: async (_id, a: any) => {
        const page = await lib.read(a.id, a.offset ?? 0, 12_000);
        if (!page) throw new Error("no file with this id");
        const end = (a.offset ?? 0) + page.text.length;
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
  ];
}
