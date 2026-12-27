# mirza-agent

Mirza as one agent with one endless session per user, on `@earendil-works/pi-agent-core`. It lists, searches, reads, renames and removes the user's library, reads the old chat, and makes outputs (notes, summary, PDF, Word, subtitles, voice, video) with Mirza's engines. Decision paper: [docs/AGENT_REWRITE_2026-12.fa.md](../docs/AGENT_REWRITE_2026-12.fa.md).

mirza-bot receives the message, calls `POST /turn` here, and shows the answer. A button tap goes to `POST /answer`.

- `src/serve.ts` the service. `src/chat.ts` one turn and its log line. `src/agent.ts` prompt, model gateway, step limit. `src/tools.ts` the tools. `src/outputs.ts` the output tool, its jobs on disk and delivery. `src/shelf.ts` rename and remove (remove waits for a button tap). `src/toolkit.ts` the engines. `src/bot.ts` sending through mirza-bot. `src/session.ts` what stays in view. `src/bench.ts` model comparison on an invented library.
- **Rights.** The agent has no key of its own. With each message mirza-bot gives a signed grant for one user and one chat (24 h). Engines, the chat model, sending and files all go through mirza-bot's `/agent/*` routes with that grant; mirza-bot sets the user and the wallet. `src/mongo.ts` reads the library collections directly, always filtered by the user of the turn.
- **Where it runs.** Only in the test bot `@mdfier_bot`, for the owner only (`mirza-agent-test-bot`, a separate copy of mirza-bot from branch `feature/agent-core`, with its own database). The main bot does not use it, and must not until the owner has tested it there and names the main bot.
- **In the Qalam app.** Test builds (`-PagentUrl=https://agent-test.getmirza.ir/api/bot/v1/agent/app`) talk to it through the test bot (`apps/bots/agent/app_chat.py`, branch `feature/agent-app`): same user, same chat, so one session and memory. Message ids of the app start with `app`; what they ask is answered in the app only. Events carry `surface: app|bot`; one trace id goes from the phone to the engine.
- **Who gets it.** `AGENT_CORE_USERS` and `ONLY_MESSENGER_IDS` in `~/.config/mirza/agent-test-bot.env`.
- **Webhook.** `mdfier-app-1` sets a webhook on the same token when it starts, and then answers too. If answers come twice, call `deleteWebhook` on the token.
- **If it fails.** Nothing done yet: the old path answers. Something done: the user is told, and it is not repeated.
- Test: `bun test && bun run check`. Compare models: `OPENROUTER_API_KEY=... ONLY=luna REPEAT=3 bun run bench`.
- Run on uln: `docker compose up -d --build`. Logs: `docker logs mirza-agent-agent-1`, `docker logs mirza-agent-test-bot` (counts only, no user text).
- Follow one message: `agent.turn` and `agent.output` here, `agent_core` in mirza-bot and `x-trace-id` in ai-toolkit share one id. `status: failed` carries `reason`. After a restart unfinished jobs continue; a paid job whose state is unknown is reported, not repeated.
