# OpenCode 2.5.1 Linux x64 probe

The npm tarball matched the registry SHA-512 before extraction. The digest
of `package/bin/opencode`, tag commit, tarball integrity and the SHA-256 of
the private server's `GET /openapi.json` response are in `artifact.json`.
Help probes ran in an empty home with automatic updates disabled. Trailing
whitespace was stripped.

The private HTTP probe used a temporary workspace, separate HOME and XDG
roots, random environment-only password and the OpenAI-compatible loopback
provider in `../../census/harness-common.mjs`. The response script requested
a read of a synthetic file, then returned text. In a second run the process
used an explicit `OPENCODE_DB` and an ask rule for all actions. The server
wrote the named database. A simple string form and a permission request
used no external model. These observations describe a limited probe.
They do not constitute the full governed census.

| Native carrier | Observed behavior |
| --- | --- |
| `POST /api/session` | The session is in `data`. The directory is in `location.directory`. The rules array is `permissions`. |
| `POST /api/session/{sessionID}/prompt` | The caller's `id` and `text` return a user item. `session.inbox.enqueued` carries the matching `inboxID`, `sessionID` and `item.type=user`. |
| `GET /api/event` | The stream sends `data` objects. Durable events have `aggregateID`, `seq` and `version` inside `durable`. |
| `session.execution.started` through `session.execution.succeeded` | A single execution spanned two steps. Each `session.step.ended` carried per-step tokens. `session.usage.updated` accumulated both steps. |
| `session.tool.input.started`, `session.tool.called`, `session.tool.success` | The tool name, input and returned content joined on the call's `id`. |
| `session.text.delta`, `session.text.ended` | The same `assistantMessageID` and `ordinal` joined the delta to its final text. |
| `GET /api/session/{sessionID}/context` | The response contained the user message, tool-bearing assistant message, final assistant message and a terminal idle row in chronological order. |
| `form.created`, `form.replied`, `permission.asked` | The creation event nested its session and fields inside `form`. A keyed answer received HTTP 204. The permission had an action and resources. |
| `GET /api/model` | Immediately after startup the catalog was empty. Built-in models appeared before the configured test model. |

The opt-in test in `packages/adapter-opencode/src/opencode-candidates.live.test.ts`
also ran a real attached terminal and a second process resuming the same session.
See the adapter README for reproduction commands. The 1.19.6 run used the
same isolated test on the original attach protocol.
