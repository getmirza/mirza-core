/** Starting a new talk or going back to an earlier one, asked in words. The bot's /new and /chats do the same without the model. */
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { SessionStore } from "./session.ts";
import { withPersianDate } from "./tools.ts";

export class Talks {
  /** The change to make when this message is answered: before that it would be saved over. No id = a new talk. */
  next?: { id?: string };
  constructor(private store: Pick<SessionStore, "talks">) {}

  tool(): AgentTool<any> {
    return {
      name: "chats",
      label: "chats",
      description: "The user's talks with you: start a new one, list them, or open an earlier one. Only when the user asks for it; a new subject alone needs no new talk.",
      parameters: {
        type: "object",
        properties: { action: { type: "string", enum: ["new", "list", "open"] }, id: { type: "string", description: "open: from the list" } },
        required: ["action"],
      },
      execute: async (_id, a: any) => ({ content: [{ type: "text", text: await this.run(a) }], details: {} }),
    };
  }

  private async run({ action, id }: { action: string; id?: string }): Promise<string> {
    const all = await this.store.talks();
    if (action === "list") return JSON.stringify(all.slice(0, 15).map((t) => (t.at ? withPersianDate({ ...t, date: t.at }) : t)));
    if (action === "open" && !all.some((t) => t.id && t.id === id)) throw new Error("no talk with this id; list them first");
    this.next = action === "open" ? { id } : {};
    return action === "open" ? "it is open from the user's next message on; say so in one short sentence" : "a new talk starts with the user's next message; say so in one short sentence. Files, notes and standing orders stay";
  }
}
