# OpenCode adapter

OpenCode 1.x remains the default. The last release verified on every required
platform is 1.19.5. A Linux x64 native TUI test also passed on 1.19.6.
The 1.19.6 root, serve and attach help and the published SDK OpenAPI document
match 1.19.5.

Both release lines reject programmatic `paste-only` requests before sending
any prompt. Paste directly into the terminal to stage a draft.

## Try OpenCode 2.5.1

Install `@opencode/cli@2.5.1` separately and point the host's OpenCode
executable at it. Upstream's default installation can replace a 1.x binary.
Choose a private, absolute data directory that persists across launches.

```ts
import { join } from 'node:path';
import { homedir } from 'node:os';

const agent = await runtime.spawn({
  agent: 'opencode',
  agentOptions: {
    experimentalV2DataHome: join(homedir(), '.puppeteer', 'opencode-2'),
  },
});
```

The same option is accepted by `createOpenCodeTuiSession` and
`prepareOpenCodeTuiSession`. It selects the exact 2.5.1 binary and a
separate `puppeteer-opencode-v2.db` under that directory. This avoids
opening and migrating your 1.x session database. The adapter sets
`XDG_DATA_HOME` and `OPENCODE_DB` and disables automatic updates for this
launch. The user's other configuration and environment still apply. Use the
same directory to resume a 2.5.1 session. Continuations retain the directory
and release line. They omit backend credentials.

OpenCode 2 resumes with its saved permissions, agent and model. Supplying
`permission` (including an empty array), `agent` or `model` on resume
returns `UNSUPPORTED_RESUME_OPTIONS` before the server starts. Start a new
session to apply different settings.

The adapter starts a private authenticated loopback server and opens
`opencode --server <origin> --session <id> <directory>`. It confirms a prompt
only when the matching session's user message arrives on the native event
stream. A confirmed 2.x receipt omits the optional turn ID because steering
and queued messages can share one execution. The first delivered message
identifies that execution in live events and restored history.
It observes execution, text, tool calls, permissions, forms, model
selection, step usage and interruption. Unknown session events remain
available as `adapter:native-event`.

## Candidate limits

- OpenCode 2.5.1 has been exercised locally on Linux x64. The protected
  platform matrix, complete Surface model and Imposter persona still target
  the verified 1.x release.
- Configure the model directly on the session or pass the same
  `experimentalV2DataHome` to `createOpenCodeModelService` for experimental
  model discovery. The built-in prelaunch catalog, installation management,
  named profiles and extension services remain on the 1.x line.
- Managed shell invocation uses the 1.x grammar by default. Direct callers of
  `normalizeOpenCodeNativeInvocation` can pass
  `{ experimentalV2DataHome }` as the second argument to select the 2.5.1
  grammar. Only bare sessions and exact session selection are managed.
- Reconnect reads the most recent execution, tool states and pending interactions. The
  volatile stream cannot replay missed deltas. Child session monitoring,
  complete historical reconstruction and 1.x monitor capability reporting
  are outside this candidate. Answer conditional or typed forms in the TUI.

## Reproduce the native check

From this package, run the following command with the corresponding local
binary. Set `OPENCODE_CANDIDATE_LIVE=1.19.6` for the 1.x candidate.
The test uses disposable homes and a local model provider.

```sh
OPENCODE_CANDIDATE_LIVE=2.5.1 PUPPETEER_OPENCODE_BIN=/absolute/path/to/opencode \
  pnpm exec vitest run src/opencode-candidates.live.test.ts
```
