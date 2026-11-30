# Project-local feedback memory

## Goal

Notice explicit dissatisfaction with the coding agent's work, interpret it using the previous active-branch work episode, and remember actionable corrections for later conversations. Never delay the current answer for classification or extraction. Only dissatisfaction is in scope; calm preferences are not classified for now.

## Flow

A global Pi extension captures each non-command human input and the prior active-branch episode. It synchronously writes a small local pending job, then returns immediately. A background worker calls Jev with the complaint text; above a conservative Noul threshold it calls a separate chat model configured by `PI_FEEDBACK_MEMORY_MODEL` (`PI_COMMIT_MODEL` is a legacy fallback). The chat model sees the previous task, visible agent text, tool names and paths, current complaint, and existing rules, and returns JSON with `save` or `skip`. Ambiguous reports are skipped. Code validates and deduplicates rules before atomic persistence. A short bounded view of stored rules is inserted into future user runs' system-prompt sections. The current run never waits for feedback analysis.

## Reliability and boundaries

Pending jobs are stored under the project's `.pi/feedback-memory/`; a local Git exclude prevents committing this directory. A process lock serializes background workers for a project and is recoverable after process death. Quota errors retain jobs and pause the worker for 15 minutes; other failures retry with exponential backoff capped at one hour, without a fixed attempt limit. Users are notified of failures. No background exception may block Pi. The memory remains editable by the user. The extension does not rewrite `AGENTS.md`. Neither credentials nor tool output nor tool command arguments are stored in background jobs. JEV_TOKEN and PI_FEEDBACK_MEMORY_MODEL are read from the Pi process environment; the full complaint and selected agent episode are sent to the respective external providers.

## Verification

Unit tests cover episode boundaries and private-output filtering, durable queue and lock, memory deduplication, Jev request/validation and structured extraction parsing. TypeScript is checked against the current Pi extension types. Live Jev/model calls require the user's credentials and are not part of automated tests.
