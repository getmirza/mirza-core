# mirza-core

Core of Mirza's next version: a conversational agent, plus the harness that guarantees every request reaches a result. The plans are in the hub repository: `docs/NEXT_VERSION_PLAN_2026-10.md` covers what and why, and `docs/V2_TECHNICAL_PLAN_2026-10.md` covers how.

The core is built in small pieces. Each piece has a Persian reading guide in `docs/reading-guide/`. Start with `0.1-skills-catalog.md`. The first working slice (voice to text, durable case, restart test) is in `1-skeleton-voice-to-text.md`, and the promises as tests are in `0.3-promises.md`.

Tests run on uln, never on the workstation. The reading guide has the command.

## Resending a lost submit (MIRZA_CORE_IDEMPOTENT_SUBMIT)

Every submit carries one Idempotency-Key per case, so ai-toolkit answers a resend with the first task and bills once. The resend itself is off by default.

1. Deploy ai-toolkit with the Idempotency-Key support first (branch `feature/transcribe-idempotency`).
2. Set `MIRZA_CORE_IDEMPOTENT_SUBMIT=true` and restart the worker.
3. Before you roll ai-toolkit back to a version without the key, set it to `false` and restart the worker first. Otherwise a resend can bill twice.

Even when it is on, the worker resends only after an answer from ai-toolkit has shown that it stores the key, and only within `MIRZA_CORE_OUTAGE_BUDGET_SECONDS` of the first lost answer. Outside those limits, the case fails with «ارسال نامطمئن» as before. A log line "ai-toolkit did not store the Idempotency-Key" means the deployed ai-toolkit ignores the key: set the flag to `false`.
