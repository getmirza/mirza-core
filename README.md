# mirza-core

Core of Mirza's next version: a conversational agent, plus the harness that guarantees every request reaches a result. The plans are in the hub repository: `docs/NEXT_VERSION_PLAN_2026-10.md` covers what and why, and `docs/V2_TECHNICAL_PLAN_2026-10.md` covers how.

The core is built in small pieces. Each piece has a Persian reading guide in `docs/reading-guide/`. Start with `0.1-skills-catalog.md`. The first working slice (voice to text, durable case, restart test) is in `1-skeleton-voice-to-text.md`, and the promises as tests are in `0.3-promises.md`.

Tests run on uln, never on the workstation. The reading guide has the command.
