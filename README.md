# pi-feedback-memory

A [Pi](https://github.com/badlogic/pi-mono) extension that detects dissatisfaction with the coding agent using Jev and asks a configured chat model to extract a durable, project-specific correction. The current agent response does **not** wait for either model. Corrections affect only future prompts.

## Install

Requires Pi 1.5.0+, Node.js 22+, a Git repository for each project, a [Jev API token](https://typesafe.ai/) and a chat model available in Pi. The extension sends user messages to Jev and, when dissatisfaction is detected, sends the message and recent visible agent work to the configured chat model. **Do not enable it for conversations that must not be sent to those services.**

Set `JEV_TOKEN` and `PI_FEEDBACK_MEMORY_MODEL` in the **Pi process environment** (not in project files). The model value is a Pi `provider/model` identifier for which Pi has credentials, for example `zai/glm-5.3-flash` if available in your installation. Environment variables in `.zshrc` only apply if Pi was launched from a shell that inherited them; GUI launches may need separate environment setup. The former `PI_COMMIT_MODEL` variable remains supported as a fallback; `PI_FEEDBACK_MEMORY_MODEL` takes precedence when both are set.

Once the repository is public, install it as a Pi package:

```sh
pi install git:github.com/Sergionius/pi-feedback-memory
```

Reload Pi after installation. For development from a local checkout, use `pi install ./path/to/pi-feedback-memory` instead. Don't install both copies simultaneously. The package is installed from Git; it is not published to npm.

## Operation

- Each ordinary user message is queued to `<project>/.pi/feedback-memory/pending/` and passed to Jev (`jev-latest`). Jev gets **only the new user text** and evaluates whether it expresses dissatisfaction with the coding agent's work, not with third parties or product bugs.
- At probability >= 0.75, the model named by `PI_FEEDBACK_MEMORY_MODEL` receives the new message plus the previous user request and the agent's visible work on the active branch. Tool output, command arguments and private reasoning are excluded. The model can abstain. Results are validated before storage.
- Accepted actionable corrections are stored in `<project>/.pi/feedback-memory/memory.json`, locally ignored through that project's `.git/info/exclude`. The extension refuses to use an already tracked memory path. The last 30 rules (up to 6000 characters) are included in the next user turn's system-prompt sections; current explicit user instructions take precedence.
- A durable queue survives a Pi restart. Explicit provider quota/rate-limit errors pause processing for 15 minutes (persisted per project); queued messages are retained and retried when the timer fires in a running session or on a later prompt/restart. Other failures, including an invalid evidence quote, retry with exponential backoff up to one hour. Jobs are not silently discarded after a fixed number of attempts. This is best-effort background processing: an immediate next prompt may precede the completed analysis. `/feedback-memory` shows the local path, rule count, pending/waiting count and quota retry time. Edit or delete unwanted rules in `memory.json` while Pi is idle; pending jobs remain in `pending/` until processed.

The queue and memory live on disk, not in Git. If you no longer want your messages analyzed, disable or uninstall the extension; existing local data can be removed by deleting `<project>/.pi/feedback-memory/`.

## Development

```sh
npm ci
npm test
npm run typecheck
```

The automated tests mock remote requests; they do not verify live Jev/model credentials.
