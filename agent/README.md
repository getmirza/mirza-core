# mirza-agent (prototype)

Mirza as one agent with one endless session per user, on `@earendil-works/pi-agent-core`. It lists, searches and reads the user's library and old chat, and makes outputs (notes, summary, PDF, Word, subtitles, voice, video) with Mirza's engines. Decision paper: [docs/AGENT_REWRITE_2026-12.fa.md](../docs/AGENT_REWRITE_2026-12.fa.md).

- `src/agent.ts` prompt, model gateway, step limit. `src/tools.ts` the tools. `src/outputs.ts` the one output tool, its jobs on disk and delivery. `src/toolkit.ts` calls to the engines. `src/telegram.ts` sending. `src/session.ts` what stays in view. `src/chat.ts` one turn and its log line. `src/bot.ts` the development bot (owner only). `src/bench.ts` model comparison on an invented library.
- Test: `bun test && bun run check`. Compare models: `OPENROUTER_API_KEY=... REPEAT=4 bun run bench`.
- Run on uln: `docker compose -f compose.dev.yml up -d --build`. Logs: `docker logs mirza-agent-dev-bot-1` (counts only, no user text).
- Outputs need `MIRZA_API_KEY` in the env file: the owner's own key from the dashboard, never a service key. The engines then act for and charge that account only. Without it the bot runs and says outputs are not connected.
- Follow one output: `agent.turn` and `agent.output` share `trace`; ai-toolkit gets the same id as `x-trace-id`. `status: failed` carries `reason`; the user is told too. After a restart unfinished jobs continue; a paid job whose state is unknown is reported, not repeated.
- Not for production as is: `src/mongo.ts` reads ai-toolkit's collections directly and the chat model is called with the platform's OpenRouter key without charging the user.

## Rollback of the development bot

The token belongs to `@mdfier_bot`, whose webhook was removed for polling.
Stop this service, then call `setWebhook` with `https://mdfier.uln.me/api/ai/v1/bots/webhook/mdfier_bot`.
Restarting `mdfier-app-1` may set that webhook again; polling then fails with `agent.poll_failed` 409.
