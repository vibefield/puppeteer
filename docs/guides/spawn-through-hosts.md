# Spawn-Through for Terminal Hosts

**Status:** Current host guide, 2026-09-27 (PU-17; PU-9a: what an invocation is, and strict; 2026-11-06: the forwarder
runtime a single executable lends, §9)

**Audience:** Developers of an application that owns terminals — a desktop app, a daemon — and wants a command a
person types in one of them to start as a managed Puppeteer session

**Companions:** `docs/rfcs/004-layered-agent-runtime.md` defines the launch boundary (`launchProviders()` →
`prepareInvocation()` → `adoptPrepared()`, with `classifyInvocation()` to ask first what an invocation is); the kit
lives in `packages/runtime/src/host/spawn-through/` and is exported as `@vibefield/puppeteer-runtime/spawn-through`;
Godview (`apps/godview`) is the reference host.

A person types `<name> …` in a shell your application gave them. With spawn-through, that command becomes a managed
session in the same terminal, with the same pid, before the agent draws its first byte: Runtime, its monitor and every
control see it exactly as they see a session the host spawned. Nothing proxies the terminal and nothing reads it. The
invariant is:

> **The shim asks. The host decides. The adapter prepares. The shim execs in place.**

`<name>`, `<home>` and similar values below are placeholders.

## Contents

1. [What the kit gives, and what a host supplies](#1-what-the-kit-gives-and-what-a-host-supplies)
2. [One launch, end to end](#2-one-launch-end-to-end)
3. [The shim home](#3-the-shim-home)
4. [The rendezvous, and why it is files](#4-the-rendezvous-and-why-it-is-files)
5. [The launcher, and why](#5-the-launcher-and-why)
6. [Shell integration](#6-shell-integration)
7. [Strict: what an invocation is, and when a host refuses one](#7-strict-what-an-invocation-is-and-when-a-host-refuses-one)
8. [Security](#8-security)
9. [What a host does itself](#9-what-a-host-does-itself)
10. [Limits](#10-limits)

---

## 1. What the kit gives, and what a host supplies

| The kit gives | The host supplies |
| --- | --- |
| the shim (`./spawn-through/shim`) | its bundle, and the runtime that runs it (§5) |
| `materializeShims`: the home, a launcher per name, the zsh integration | the home's path; which names to intercept |
| `writeRendezvous` / `readRendezvous` / `clearRendezvous` | a fresh, random bearer, and its custody; its label |
| `startSpawnThroughGateway`: the loopback listener, the strict parser | the listener's lifetime |
| `prepareSpawnThroughLaunch`: classify → terminal → prepare → adopt | `resolveTerminal`: which terminal holds a pid; the words of a refusal |
| `writeTerminals` / `readTerminals`: the shells the host owns | the list, kept current (§7) |
| `findOwningProcess`, `readProcessTable`: a process's ancestry against a list of owners | — (a host's `resolveTerminal` can use them) |
| `shellIntegrationEnvironment`: what a born shell needs | the shells, and their environment |
| `watchProcessExit`, `processStartedAt`: an adopted pid's exit and identity | its records, and reporting the exit |

The kit knows no terminal library and no vendor. The names it intercepts come from `launchProviders()`: each adapter
that supports native invocation declares its command names, its real executable, and the complete allow-list of
environment variables the adapter accepts from a shell. The host decides which of those it offers.

## 2. One launch, end to end

1. The person types `<name> --flag` at a prompt. The shim directory is first on the shell's PATH, so the shell runs the
   launcher `<home>/bin/<name>`.
2. The launcher `exec`s the host's runtime on `<home>/lib/agent-shim.cjs`. The launcher, the shim and — later — the
   agent are one pid, and its parent is the shell.
3. The shim reads `<home>/launch-providers.json` and `<home>/gateway.json`, finds the provider that owns `<name>` and
   the real executable, and sends one JSON line to the gateway: the provider, the cwd, the argv after the name, only the
   allow-listed variables, its own pid and its parent's, the name it was run as, and whether its input and output are a
   terminal (`interactive`). A shell execs far more than the gateway reads, so the shim holds the line to the
   gateway's bounds (`boundSpawnThroughLaunch`: Core's `AGENT_NATIVE_INVOCATION_LIMITS`, 8,192 units an argument,
   256 arguments, 32 variables of 8,192 units, and 64 KiB a line): it cuts what is over them, and a request it cut
   says so (`bounded`). Only the request is cut: a fallback runs what was typed, whole.
4. The gateway checks the bearer first, then parses strictly; the host's handler calls `prepareSpawnThroughLaunch`. It
   asks the runtime what the invocation is (`classifyInvocation`: the adapter's grammar, nothing prepared), asks the
   host which terminal contains the pid, prepares the invocation (the adapter normalizes the argv and chooses its hooks,
   sockets and logs), adopts the preparation in that terminal with that pid (cancelling it if adoption fails), lets the
   host record the run, and answers `exec` with the adapter's recipe. A session the shim had to cut is never prepared:
   a managed launch would carry the cut (`request-too-large`, §7).
5. The shim `execve`s the recipe in place. The agent starts managed, in the terminal the person typed into.

Any other answer is a decline, with a code (§7): `fallback` execs the real executable with the original argv — a version
query, a one-shot run, an agent outside the host's terminals all run this way — and `refuse` (a strict host, in one of
its own terminals) execs nothing, prints the host's words and exits 75.

## 3. The shim home

The host chooses the path; the kit owns everything inside it.

```text
<home>/                       0700
  gateway.json                0600   the rendezvous (writeRendezvous)
  launch-providers.json       0600   AgentLaunchProvider[] with each command's real executable (writeRendezvous)
  terminals.json              0600   the shells the host owns (writeTerminals, §7)
  bin/<name>                  0700   one launcher per name — this directory is PUPPETEER_SHIM_DIR
  lib/agent-shim.cjs          0600   the bundled shim, copied from the host's build
  zsh/.zshenv                 0600   the zsh integration
```

`materializeShims({home, names, script, runtime, strict?, hostLabel?})` writes `bin/`, `lib/` and `zsh/`. It is
idempotent — an identical call rewrites no file, so a shell running a launcher at that moment is untouched — and it
removes the launcher of any name no longer asked for. It refuses, before writing anything, a name outside Core's
command-name rule (a name is written into a shell script), a relative home or runtime, runtime variables named `PATH`
or `PUPPETEER_SHIM_*`, and a label no shim could say. Every file is published by writing a temp file in the same
directory, setting its mode, and renaming it over the name: no reader sees a half-written file.
`spawnThroughLayout(home)` spells every path.

Call `materializeShims` at every start: the launchers name the runtime and the bundle of the host that wrote them.

Where the home lives is the host's choice, and two facts bind it:

- **A home under the system temp directory is emptied by the operating system's cleaner.** macOS deletes the files
  there that were not accessed for about three days, nightly, and leaves the directories — seen on 105 homes that
  hosts had left behind, every file gone and every directory kept. A host that lives longer keeps its home elsewhere,
  or re-runs `materializeShims` and `writeRendezvous` on a timer with the values it started with: both are
  idempotent, so a home nothing touched is rewritten by nothing, and what the cleaner took comes back.
- **The home's path is permanent for a host whose shells outlive it.** It lives in every integrated shell's
  environment (`PUPPETEER_SHIM_DIR`, and the `PATH` built from it), so a host that restarts under shells it left
  running comes back to the same path: a new one reaches only the shells born after it.

## 4. The rendezvous, and why it is files

A shell's environment names only its shim directory. Everything that changes with the host lives in files the shim
reads at **every** invocation:

```json
{
  "format": 1,
  "transport": "tcp",
  "host": "127.0.0.1",
  "port": 50123,
  "token": "<bearer>",
  "strict": false,
  "retryMs": 8000,
  "writtenAt": "2026-09-27T21:00:00.000Z",
  "pid": 4242,
  "hostLabel": "<label>"
}
```

A host's shells can outlive it: a daemon restarts under panes a person is still using. A port and bearer baked into a
shell's environment at birth go stale at the first restart; files do not. The shim follows a host that restarted, moved
port, rotated its bearer, turned strict on, or installed another agent — with no change to any shell.

- `writeRendezvous(home, {port, token, strict, retryMs?, launchProviders, imposterExecutable?, hostLabel?})` publishes
  the provider table, then the rendezvous. It throws, before writing, on values no shim could use. Like
  `materializeShims` it is idempotent: an identical call rewrites no file, and a rendezvous that says the same keeps
  the time it was written (`writtenAt`).
- `hostLabel` (1–64 printable characters) is the host's name. The shim prints it at the head of every line, where a
  host without one gets `puppeteer`, and says it in place of "the host" in its own sentences (§7). A label a shim
  cannot read is dropped, never a reason to lose the host.
- `readRendezvous(home)` and `readLaunchProviders(home)` never throw: a missing, unreadable or invalid file is
  `undefined`.
- `clearRendezvous(home, {token})` at exit removes `gateway.json` only. The provider table stays, so a shim that runs
  while no host listens still finds the real executable. With the bearer it wrote, a host withdraws only its own
  rendezvous, never a successor's that started before it finished exiting.
- `imposterExecutable` names the imposter's `ai` a host chose; without it the shim takes the first `ai` on PATH outside
  the shim directory.

## 5. The launcher, and why

A host cannot assume `node` on a pane's PATH, or a new enough one: the shim execs in place with `process.execve`, which
Node.js added in 22.15.0 and 23.11.0 — so 22.15 or later on the 22 line, 23.11 or later on the 23 line, any from 24;
23.0 to 23.10 do not have it. The shim looks for the function itself, never at the version, and exits 127 saying so
when it is absent. So a launcher is a POSIX `sh` file that execs the runtime the **host** names:

```sh
#!/bin/sh
# <name> — puppeteer spawn-through launcher (generated)
export PUPPETEER_SHIM_NAME='<name>' PUPPETEER_SHIM_HOME='<home>'
export PUPPETEER_SHIM_STRICT='0' PUPPETEER_SHIM_STRIP='ELECTRON_RUN_AS_NODE'
export PUPPETEER_SHIM_LABEL='<label>'
export ELECTRON_RUN_AS_NODE='1'
exec '<runtime>' '<home>/lib/agent-shim.cjs' "$@"
```

The label line is written only for a `hostLabel`: the launcher's say, like `strict`, for when no rendezvous is
readable — the moment the shim speaks for a host that is gone.

- `runtime.command` is an absolute path; `runtime.args` lead the shim; `runtime.env` holds what the runtime itself needs
  — `ELECTRON_RUN_AS_NODE=1` for the host's own Electron binary, the last choice of runtime (§9). Every word is
  single-quoted for `sh`, so a home under `Application Support`, or with a quote in it, is safe.
- The shim removes every `runtime.env` name before it execs anything, so the agent never inherits them — name only
  variables the runtime needs. A recipe that sets one of those names itself keeps its value: the recipe is exact.
- The variables are exported on their own lines: POSIX leaves unspecified whether assignments prefixed to `exec` are
  exported.
- `exec` all the way down: one pid from the shell's fork to the agent. The host's `resolveTerminal` looks for exactly
  that process.

## 6. Shell integration

`shellIntegrationEnvironment({home, shell, environment})` returns the variables to add to (or replace in) the
environment of a shell the host births.

### zsh — give `ZDOTDIR` back first

For zsh it returns `ZDOTDIR=<home>/zsh`, `PUPPETEER_ORIGINAL_ZDOTDIR` (the person's own, or empty) and
`PUPPETEER_SHIM_DIR`. zsh reads `<home>/zsh/.zshenv` first, and the integration's **first lines** restore the person's
`ZDOTDIR` (or unset it). This is the law of the integration: left pointed at the host's directory, every later
startup file would be looked for there, and macOS's `/etc/zshrc` (`HISTFILE=${ZDOTDIR:-$HOME}/.zsh_history`) would put
the person's history — and compinit its dump — in the host's home. With `ZDOTDIR` given back, `.zshenv`, `.zprofile`,
`.zshrc`, `.zlogin`, the history file and the completion dump are all the person's.

In an interactive shell the integration registers a `precmd` hook that puts the shim directory first on PATH, once,
before every prompt — so after every startup file. A profile that reorders PATH (`path_helper`, a version manager, a
framework) cannot put the real executable ahead of the launcher; another `precmd` hook registered after this one can
(direnv's does, for a directory whose `.envrc` adds to PATH). A person leaves by unsetting `PUPPETEER_SHIM_DIR`; the
hook then stands aside. A non-interactive `zsh -c` is not integrated, and neither is an interactive shell a person
starts inside an integrated one: it reads only the person's own files.

The hook also forgets zsh's command hash when the set of launchers changes. zsh remembers where it found each name
(`HASH_CMDS`) and, with `HASH_DIRS`, how far down PATH it has read, and only a PATH assignment or `rehash` clears
either: without it, a launcher written after a shell's birth — the host's first start, an agent offered later — would
never be found by a name the shell had already run, nor past a directory its search had already read. Each prompt
globs the shim directory, and `rehash` runs only when the launchers differ from the last set the hook saw, so a
launcher written after a shell's birth is found at its next prompt. A shell reads the integration once, at its birth:
one born before the host upgraded the kit keeps the hook it was born with for its life.

The tests prove this in a real zsh with a throwaway `HOME` and `ZDOTDIR`: `ZDOTDIR` restored or unset, the person's
files read, the history file theirs, the hook present only when interactive, a piped `zsh -i` resolving `<name>` to
the launcher at its first prompt and again after `export PATH=<real dir>:$PATH`, and a launcher moved in during the
shell's life found at the next prompt — by a name the shell had already run, and past a directory its last search had
already read.

### bash, fish and the rest — not yet integrated

For any other shell the function puts the shim directory first on the PATH the shell is born with. That is best
effort: the shell's own startup files may reorder PATH, and nothing puts it back. Bash (through `--posix` and `ENV`)
and fish (through a `vendor_conf.d` on `XDG_DATA_DIRS`) are later slices.

## 7. Strict: what an invocation is, and when a host refuses one

A strict host runs an agent in its own terminals as a managed session, or not at all. It refuses nothing else: not a
command that is not a session, and not an agent outside its own terminals. The division of labour is the law of this
section: **the adapter states the fact of what an invocation is; the host owns the policy for its own terminals; the
kit never refuses what is not a session in a terminal the host owns.** The kit and the runtime hold no CLI grammar.

### What an invocation is

An adapter's normalizer reads the argv a person typed and answers one of three things:

| The adapter answers | What the invocation is | For example |
| --- | --- | --- |
| `accepted` | an interactive session here, every argument carried | `<name>`, `<name>` resuming a conversation |
| `passthrough`, kind `utility` | it runs no agent | a version query, help, a management subcommand |
| `passthrough`, kind `one-shot` | it runs an agent non-interactively, in this process | a print or exec mode |
| `passthrough`, kind `elsewhere` | it starts or opens an agent that does not live in this process | a background, cloud or attach command |
| `rejected`, with the `argument` | an interactive session here that the managed launch cannot carry | an option the adapter cannot pass on, or has never seen |

A passthrough describes the final native route, not merely the presence of a
help or print-looking flag. Parsed utility flags can be cancelled later; an exit
flag may need input or an explicit interface selector. The pure Core reader can
defer utility options and give an adapter the arity-resolved options for those
dependent decisions. Unknown arity still stops classification. Exact native entry
shortcuts remain adapter-owned and do not acquire invented parser aliases.

`runtime.classifyInvocation(invocation)` asks the adapter and nothing more: it makes the checks `prepareInvocation`
makes before it prepares anything (the schema, the provider and its capability, the environment allow-list, the
adapter's grammar) and starts no run, prepares nothing, writes no file and starts no process. It never returns the
adapter's options. The failures that are not the adapter's word come back as `unsupported`. `prepareInvocation` answers
a passthrough with `NATIVE_INVOCATION_PASSTHROUGH` (the kind in `error.passthrough`) and a rejection with
`INVALID_NATIVE_INVOCATION` (the argument in `error.argument`).

**Its input and output.** The shim says in its request whether its standard input and output are both a terminal
(`interactive`). A launch whose output is redirected (`<name> "…" > out.txt`) or whose input is piped is a one-shot run
whatever its argv says: the agent itself switches to non-interactive output. A request from a shim that predates the
field reads as interactive.

### What a host answers

| The launch | Not strict | Strict |
| --- | --- | --- |
| a passthrough, of any kind | runs as typed | runs as typed |
| accepted or rejected, but its input or output is not a terminal | runs as typed | runs as typed |
| in no terminal of the host's | runs as typed | runs as typed |
| accepted, interactive, in the host's terminal | managed | managed |
| rejected, interactive, in the host's terminal | runs as typed | refused, naming the argument |
| a session whose request the shim had to cut to the gateway's bounds (`bounded`), interactive, in the host's terminal | runs as typed | refused (`request-too-large`) |
| a launch the agent's own adapter refused, for a reason the person can act on (settings that turn every hook off, say), interactive, in the host's terminal | runs as typed | refused, in the adapter's words |
| an agent the host cannot manage (unsupported, no imposter, a failed preparation or adoption), interactive, in the host's terminal | runs as typed | refused |

"Runs as typed" is `fallback`: the real executable, the original argv, unmanaged. **The rule of refusal:** the kit
answers `refuse` only when all three hold — the host is strict; the invocation is an interactive session (the adapter
did not call it a passthrough, and its input and output are a terminal); and the process is in a terminal the host
owns (`resolveTerminal` answered one). `prepareSpawnThroughLaunch` establishes them in that order: it classifies first,
so a version query never waits on a terminal lookup; then it resolves the terminal; only then does it decline.

### `classifies`: which agents get a launcher

`nativeInvocation.classifies` is `true` when the adapter's normalizer tells a utility, a one-shot and an elsewhere
invocation apart from a session, so that its `rejected` means "a session I cannot carry". An adapter that does not
classify answers `rejected` for its own version query too, and a strict host would refuse it. **A strict host gives a
launcher only to agents whose adapters classify** (read the flag from `runtime.launchProviders()`); typed by name, any
other agent runs as the shell runs it. Absent reads as `false`.

The builtin vendor providers now classify: Claude Code, Codex, Grok, Kimi, OpenCode, Hermes,
Antigravity, Copilot, and Pi. ACP remains a protocol provider without a command launcher.
Each adapter owns its versioned grammar and captured help under `src/launch/`; option and command
censuses hold that grammar to its evidence. Classification is separate from the support ledger's
native-TUI promotion status. See [the rollout and validation record](strict-agent-rollout.md).

The seven newer grammars preserve their adapters' existing launch subsets, with native aliases
normalized into those same options. Unsupported interactive prompts, configuration overrides,
session pickers, and other unpreserved options are refused with the argument named. They are
never silently removed. Utilities and explicit non-interactive modes still run as typed.
In particular, Hermes's `-p` selects a profile, `chat -q` can seed an interactive session, and
`sessions browse` can relaunch into one; Pi's parser does not recognize `--option=value`; and
Antigravity checks whole help/version tokens even after `--`. These are adapter rules, not host policy.

### Why a strict host never refuses outside its own terminals

The launcher's directory leaks. A shell the host births puts the shim directory at the head of `PATH`, and every
process started from that shell inherits it: an editor opened from it, a terminal multiplexer's server, a detached job.
An agent typed in that editor's terminal reaches the launcher but lives in no terminal of the host's. Refusing it there
would break the agent outside the host — and with the host down, a strict shim would first wait out its whole retry
time. A strict host governs its own terminals, and nothing else.

The host places a process with `resolveTerminal`. When the host cannot — the gateway is unreachable, a request fails,
an answer cannot be read, or the gateway refuses a request it could not read or trust — the shim holds the rule itself:
it reads the list of the host's shells (`terminals.json`), reads the process table once, and walks its own ancestors.
It waits, or refuses, only when the launch is interactive and one of its ancestors is a listed shell. Anywhere else, or
when there is no list, it runs as typed, at once: nobody can say it is one of the host's terminals.

### `terminals.json`: the shells the host owns

```json
{
  "format": 1,
  "writtenAt": "2026-09-27T21:00:00.000Z",
  "terminals": [{ "pid": 4242, "startedAt": "2026-09-27T20:58:41.000Z" }]
}
```

**The host writes it**, with `writeTerminals(home, terminals)`: at its start, and whenever a terminal of its own is
born or ends. Each entry is a shell's pid and its start as `processStartedAt(pid)` reports it, so a pid the system
reused is never taken for the shell. The file is 0600 and published whole; `readTerminals(home)` never throws. An
empty list is a list: the host owns no terminal now.

`findOwningProcess({pid, owners})` is the walk: the first owner that is `pid` or one of its ancestors, matched by pid
and start, over at most 32 processes (a cycle or pid 1 ends it). The process table is read once, with `ps`
(`readProcessTable`). A host's `resolveTerminal` can pass its own terminal records as the owners and get its record
back.

### The four places strictness lives

| Place | Its refusal |
| --- | --- |
| `SpawnThroughHost.strict`: the declines of `prepareSpawnThroughLaunch` | placed: it refuses only after `resolveTerminal` answered |
| `startSpawnThroughGateway({strict})`: a bad bearer, an oversize or unreadable request, a throwing handler | unplaced: the gateway cannot place what it could not read or trust |
| `writeRendezvous({strict})`: the gateway unreachable | the shim's own, by its ancestry |
| `materializeShims({strict})`: the launcher's word while no rendezvous is readable | the shim's own, by its ancestry |

A `refuse` answer carries `placed`. The shim obeys a placed refusal wherever it runs, and an unplaced one only under a
listed shell: a request the gateway would not trust, typed in one of the host's terminals, is refused; typed in an
editor's terminal, it runs. The shim cuts what the gateway cannot carry and says so: a cut one-shot runs whole, as
typed, and a cut session in one of the host's terminals is refused, placed. When the gateway cannot be reached and an
interactive launch is in one of the host's terminals, the shim retries with backoff (100 ms doubling to 1 s) for
`retryMs`, says once that it waits, re-reads the rendezvous every try — a host that comes back is used — and then
refuses with exit 75. A shim reads the host's latest readable rendezvous first; the launcher speaks only while none has
been readable. A name with no row in the provider table, or a home with no table, is never refused: the table is the
host's word on what it manages.

### A refusal's code, and the host's words

Every `fallback` and `refuse` answer carries a stable `code` (`SpawnThroughDeclineCode`) beside its `reason`; switch
on the code, never on the reason's words:

| Code | Where |
| --- | --- |
| `unauthenticated`, `handler-failed` | the gateway's own: a wrong bearer, or a line that is not a request (one answer, whatever else the line says); a throwing handler |
| `request-too-large` | a line over 64 KiB at the gateway (unplaced: only a shim from before `bounded`, or another program, sends one), or a session the shim had to cut to the gateway's bounds (placed) |
| `invalid-request` | an authenticated request of the wrong shape (a shim of another version, at the gateway), or a process identity or intent that does not parse |
| `passthrough`, `not-interactive` | not a session: the adapter's word, or its input or output is not a terminal |
| `outside-host-terminals` | no terminal of the host's holds the process |
| `unsupported-agent`, `invalid-invocation` | the runtime offers no managed invocation for it, or would not put it to the adapter |
| `rejected-argument` | the adapter's grammar: an argument the managed launch cannot carry |
| `imposter-unavailable` | the imposter route it asked for is not available beside the host |
| `launch-refused` | the agent's own adapter refused the launch, for a reason the person can act on: `reason` is its sentence |
| `prepare-failed`, `terminal-conflict`, `adopt-failed` | the preparation failed; the terminal already runs a managed session; the adoption failed |

A person in the host's terminal reads the host's own words, under the host's own name.
`SpawnThroughHost.refusal(refused)` receives `{code, reason, argument?, providerCode?, providerId, command}` — `command` is the name
the person typed — and returns one or two lines that name the command themselves. The shim prints them after
`<label>: ` alone, where `<label>` is the host's `hostLabel`, or `puppeteer` for a host that gave none:

```text
<label>: <command> was not started: a managed session cannot carry --bare. Run <command> without it.
```

The kit keeps printable characters only, two lines at most and 400 characters at most
(`MAX_REFUSAL_MESSAGE_LENGTH`), and the shim holds what it prints to the same bound, the label inside it: the longer
the label, the less room for the words. Absent, throwing, or left empty by the bound, the words are the kit's own
(`spawnThroughRefusalMessage`), which do not name the command: the answer marks them `kitSentence`, and the shim prints
them after `<label>: <command>: `, as it does its own sentences. Return `''` for a code you do not word and the kit's
sentence says it; returned as your own words, the kit's sentence would read without the command.

With `launch-refused`, `reason` is the adapter's own sentence, already one printable line within the bound, and
`providerCode` is the adapter's code for it (Claude's `CLAUDE_HOOKS_OFF`). Word the codes you know, and say
`refused.reason` inside a sentence of your own for the rest (`<command> was not started: <reason>`); with no words of
the host's, the kit's sentence carries the adapter's: "<command>: not started, because it could not be run as a
managed session: <the adapter's sentence>".

The shim speaks for itself when the host cannot answer ("waiting for the host to start it as a managed session…",
"the host did not answer within 8 s"). Give `writeRendezvous` and `materializeShims` the same `hostLabel` and every
line carries it, in the sentence as well as at its head:

```text
<label>: <name>: waiting for <label> to start it as a managed session…
<label>: <name>: not started: <label> did not answer within 8 s
```

### Before a host turns strict on

- launchers only for agents whose adapters classify;
- `terminals.json` kept current, from the host's start;
- its own words: `refusal`, and `hostLabel`;
- `strict` in all four places.

### The limit

An agent started inside a terminal multiplexer (tmux, screen) that runs in one of the host's terminals is not in that
terminal's process tree: the multiplexer's server is not a descendant of the shell. By the rule it runs unmanaged, just
as an agent in an editor's terminal does. A host that wants to refuse it needs a rule this kit does not have yet.

## 8. Security

The adversary is a process of the same user. What the gateway's bearer lets its holder do is one thing: ask that a
process be prepared and adopted as a managed run in the terminal that contains it. The holder receives the launch
recipe of the run it asked for, and nothing of any other run.

- **The bearer is a file, never a variable.** It lives in `gateway.json` (0600, in a 0700 home), so no process
  inherits it. A same-user process can read the file, as it could read an environment: the file is not a stronger
  secret, it is a fresher one, and it never reaches an agent by inheritance.
- **The gateway listens on 127.0.0.1 only**, reads a line's bearer before anything else of it, and parses every
  request strictly (unknown keys and unbounded strings are refused; the intent is held to Core's schema). It tells a
  caller without the bearer nothing about the shape: a wrong bearer, a line that is not JSON and a wrong shape under a
  wrong bearer get one answer (`unauthenticated`). Only the bearer's holder hears that its request could not be read
  (`invalid-request`): a shim of another version.
  <!-- rv-el7-limits (1), ruled at its lean, A (James, 2026-11-06): the shim cuts its request to the bounds and marks it `bounded`; this sentence narrowed from "one answer for a wrong bearer and a wrong shape" -->
- **The shim keeps its request inside the gateway's bounds** rather than the gateway reading more: the bounds stay
  those of untrusted input from any process of the user, and a shell can exec far more than they carry. A request the
  shim had to cut is marked `bounded`; its one-shot runs whole, as typed, and its session is never managed.
- **A request's pid is self-asserted.** Anything that holds the bearer can name any pid. The host's `resolveTerminal`
  binds it: answer only for a terminal whose own evidence — the shell's pid, an ancestor walk — shows it contains that
  process. A caller can then ask only for runs in terminals where the named pid really lives; one active run per
  terminal and the host's own caps bound the rest.
- **The shim strips its own variables** (`PUPPETEER_SHIM_*`, `PUPPETEER_ORIGINAL_ZDOTDIR`, the runtime's names) and
  removes its directory from PATH — under any spelling, symlinks included — before any exec. An agent's tools that run
  the same command reach the real executable: nested runs are not managed.
- **Launch environments carry bearer tokens.** The shim never logs the token, a recipe or an environment; text from the
  gateway is printed as printable characters only, on two lines at most, bounded. A host must not log recipes or
  requests either. The one thing a host may keep is its own stable-ingress record (RFC 003), owner-only, beside its
  session records.
- **The list of the host's shells is a same-user file like the rest** (`terminals.json`, 0600). A process that
  rewrites it can make a strict shim wait and refuse, or let an agent run unmanaged — which it could do anyway, by
  running the real executable. The shim runs `ps` with its own directory taken off PATH, so no launcher stands in
  for it.
- **A run's hook bearer speaks for its agent, and so does every process the agent starts.** Claude reads the bearer
  from its own environment, which its tools inherit. Any of them can post an authenticated hook, a `SessionStart`
  with source `clear` under a new id among them: the observer follows that rotation and refuses the real session's
  hooks (403) for the run's life. A holder already has the agent's authority (it can post hooks under the real id,
  rewrite the agent's settings or stop it), so this is a recorded limit, not a defended one. What a hook can make the
  observer read is bounded: Claude's transcript rail follows only
  `<config root>/projects/<one folder>/<selected id>.jsonl` (adapter-claude `observation/session-selection.ts`), and
  by the root's own name for it when the hook reaches it through a link, so a forged hook cannot point it at a file of
  its choosing elsewhere, then or later. A same-user writer can still write under the root.
  A refused path is said once, as `adapter:native-event` `transcript-path.refused`, and is never published.
  <!-- rv-el7-limits (4), ruled at its lean, A (James, 2026-11-06): recorded, with the pin landed in code -->
- **A Codex run's app-server lets in who brings its token, and Codex's TUI comes in through a relay.** Whoever reaches
  that server can use the run's tools under its name, read the conversation and start a turn in it. It listens on
  127.0.0.1 and asks for a token of its own, which stays in the host's process: the command line shows only the digest.
  The TUI could be handed a token only in its environment, which other processes of the user can read, so the adapter's
  relay adds it. The relay lets in one guest at a time, and asks for a token of the TUI's own, which the launch carries
  in `PUPPETEER_CODEX_SCREEN_TOKEN`: a process that found only the address is turned away. This narrows the hole and does
  not close it. A process that reads the TUI's environment can be in before the TUI, or between two of its connections.
  The run says whom the relay turned away or let in after another, as `adapter:native-event` with a `diagnostic` the
  host can show: `codex-door-refused` (somebody was turned away; if that was the TUI, it ends, and the run with it),
  `codex-door-again` (somebody came in after a guest that had left: the TUI after its connection broke, or after a
  stranger), and `codex-door-open` (nobody is turned away: a Codex before 0.167.0, or a Unix socket the host asked for).
  When the host dies, the relay's port is free, and the TUI dials it for two more minutes: a process that binds it in
  that window answers the TUI in Codex's name. A host that comes back should end or replace such a TUI first.
- **A hook endpoint the host holds is free while the host is down.** Claude's decision-capable hooks (`PreToolUse`,
  `PermissionRequest`, `Stop`, `UserPromptSubmit`) post to a loopback port its settings fix for the process's life,
  and Claude honours a decision any 2xx answer carries. The listener is the host's: through a restart, a replace or a
  supersession the port is free, and a program of another local account that binds it in that window answers the
  agent's decisions. A host that comes back to a held port is refused with `next: 'retry'` and the neutral code
  `endpoint-held` (core `AgentAttachRefusedError`, carried as the failure's `error.refusal`): in its own replace
  window the holder is its predecessor, which a retry outlasts; still held after its retries, the host says another
  program holds the agent's hook connection, in its own words. Not measured: whether XNU lets another uid take the
  port while the old listener's TIME_WAIT pcbs remain. The structural cure, a listener held by a plane that outlives
  the agent, is not built here. The mod a Claude launch loads (adapter-claude `launch/session-mod.ts`) asks on the
  same port, with the same limit and the same cure. In that window the port's holder can ask it for a model, for an
  effort, for Ultracode on or off, for the draft in the prompt to be set aside, or for what the context window holds,
  and for nothing else: an answer never carries words for Claude. A draft set aside comes back by itself within some
  seven seconds, and the holder can ask again. It is told that there is a draft, or why one cannot be moved, never what
  it says, and whether Ultracode is on. Of the window it is told the sizes, the names of servers, tools and skills, and
  the paths of instruction files, never what any of them or the conversation says.
  <!-- rv-el7-limits (3), ruled at its lean, C (James, 2026-11-06): this limit and the endpoint-held code -->

## 9. What a host does itself

**Bundle the shim.** The entry is `@vibefield/puppeteer-runtime/spawn-through/shim`; importing it runs it. Bundle it into
one CommonJS file and hand the file to `materializeShims`:

```ts
import { build } from 'esbuild';

await build({
  stdin: { contents: "import '@vibefield/puppeteer-runtime/spawn-through/shim';", resolveDir: hostRoot },
  outfile: join(dist, 'agent-shim.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
});
```

**Lend the forwarder runtime when you are a single executable.** An agent runs some of its hooks and its status
lines as commands (Claude: `SessionStart`, `Setup` and both status lines), and each one relays to the adapter's
loopback ingress through a forwarder. An adapter stages that forwarder as a script and runs it with its own process's
script runner (`resolveScriptRunner`, `@vibefield/puppeteer-native-observation`): the host's Node, or under Electron a
Node on `PATH` and only then the Electron binary with `ELECTRON_RUN_AS_NODE=1`. A Node single executable has no
runner: its `process.execPath` runs only its own sealed entry, so it never runs a forwarder itself. Such a host
bundles the builtin forwarder entry into itself, the way it bundles the shim, and lends the program that runs it as
`AgentHost.forwarderRuntime`:

```ts
await build({
  stdin: { contents: "import '@vibefield/puppeteer-builtin-providers/forwarder';", resolveDir: hostRoot },
  outfile: join(dist, 'agent-forwarder.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
});

const agentHost: AgentHost = {
  spawnTerminal,
  automateTerminal,
  // Your executable in a role that runs the sealed entry above, and nothing it is handed.
  forwarderRuntime: { command: process.execPath, args: ['<your forwarder role>'] },
};
```

Every command hook and status line then runs `<command> <args...> <word> <word args...>` and nothing is staged. The
words (`claude.hook.v1`, `claude.statusline.v1`) are a protocol across releases: an agent launched by one build of
your host runs the entry the next build ships once you update in place, so they are append-only, and a role argument
you ship must be kept. A host that lends nothing and has no runner gets the adapter's refusal at launch
(`FORWARDER_RUNTIME_UNAVAILABLE`), never a session it cannot observe.

**Compose it.** A sketch of the whole host side:

```ts
import { randomBytes } from 'node:crypto';
import {
  clearRendezvous,
  findOwningProcess,
  materializeShims,
  prepareSpawnThroughLaunch,
  processStartedAt,
  shellIntegrationEnvironment,
  startSpawnThroughGateway,
  watchProcessExit,
  writeRendezvous,
  writeTerminals,
  type SpawnThroughHost,
} from '@vibefield/puppeteer-runtime/spawn-through';

const strict = true;
const hostLabel = '<label>';
// Each command's real executable, resolved on the host's own PATH to an absolute path; the names it offers. A strict
// host offers only agents whose adapters classify (§7).
const launchProviders = resolveExecutables(runtime.launchProviders()).filter(
  (provider) => !strict || provider.nativeInvocation?.classifies === true,
);
const names = launchProviders.flatMap((provider) => provider.nativeInvocation?.commands.map(({ name }) => name) ?? []);
await materializeShims({ home, names, script: bundledShim, runtime: { command: nodeExecutable }, strict, hostLabel });

const host: SpawnThroughHost = {
  runtime,
  strict,
  // The host's own shells ({pid, startedAt, terminalSessionId}), walked from the pid up.
  resolveTerminal: async ({ pid }) => findOwningProcess({ pid, owners: shells.all() }),
  // One or two lines that name the command, printed after `<label>: `.
  refusal: ({ command, code, argument }) => wordsFor(command, code, argument),
  // The ingress the adapter binds, so a run can be re-attached after the host restarts.
  launchOptions: () => ({ ingress: { onBound: rememberIngress } }),
  onAdopted: async ({ info, terminalSessionId, processId, preparationId }) => {
    records.add(info, { preparationId, startedAt: await processStartedAt(processId) });
    watchProcessExit(processId, { graceMs: 500 }, () => {
      void runtime.handleProcessExit(terminalSessionId, { exitCode: null, signal: null, reason: 'process exited' });
    });
  },
};
const token = randomBytes(32).toString('hex');
const gateway = await startSpawnThroughGateway({
  token,
  strict,
  handle: async (request) => {
    if (request.type === 'launch') return prepareSpawnThroughLaunch(request, host);
    // exec-failed: the shim could not run the recipe; it falls back in the same pid (or, strict, exits).
    await runtime.cancelPrepared(request.preparationId);
    records.withdraw(request.preparationId); // and stop that pid's watch
    return { action: 'ack' };
  },
});
await writeRendezvous(home, { port: gateway.port, token, strict, launchProviders, hostLabel });
await writeTerminals(home, shells.all());

// Every shell the host births — and, when one ends, the list again:
const environment = { ...base, ...shellIntegrationEnvironment({ home, shell, environment: base }) };
shells.add({ pid: shellPid, startedAt: await processStartedAt(shellPid), terminalSessionId });
await writeTerminals(home, shells.all());

// At exit:
await gateway.close();
await clearRendezvous(home, { token });
```

The duties, one by one:

- **Choose the runtime**: an absolute Node.js with `process.execve` (22.15 or later on the 22 line, 23.11 or later on
  the 23 line, any from 24); the host's Electron binary with `ELECTRON_RUN_AS_NODE=1` only when no such Node exists.
  The order is a measurement: under Electron 43.1.0 as Node, `process.execve` itself took a median of 4.3 s
  (78 ms–11.3 s, n=8) against 65 ms under Node on the same host at load average 165–185, and a launcher's fallback
  end to end a median of 13.1 s against 0.77 s (n=8) at load 229–282. The cause was not found, and no number was
  taken on an idle host. A host pins the Node it found at startup: if that Node is uninstalled while the host runs,
  the launchers fail until the host chooses again.
- **Lend a forwarder runtime** when your process is a Node single executable (above). A host on Node or Electron lends
  none: the adapter's script runner runs its staged forwarder.
- **Resolve the real executables** before writing the table, and decide the names; a name the table lacks is never
  intercepted by the gateway.
- **Resolve terminals from your own evidence** (Godview matches the shell's pid to the request's `parentPid`, then its
  `pid`; `findOwningProcess` walks the pid's ancestors against your shells, which also finds an agent a subshell
  started); answer `undefined` for anything else.
- **Keep `terminals.json` current**: write the list at your start and whenever one of your terminals is born or ends,
  each shell with its start from `processStartedAt`. It is how a strict shim knows your terminals while you are away.
- **Word your refusals, and name yourself**: `refusal` for the sentence a person reads, and the same `hostLabel` in
  `writeRendezvous` and `materializeShims` for the name at the head of every line the shim prints and in its own
  sentences. Without one, a person reads `puppeteer`, a name they never chose.
- **Watch the adopted pid and report its exit.** The agent is the shell's child, not yours: no exit event reaches you.
  `watchProcessExit` polls; `graceMs` gives your terminal's own exit event (completed, crashed, asked to stop) a turn
  to arrive first. Call `handleProcessExit` when it fires.
- **Handle `exec-failed`**: cancel the preparation, withdraw what `onAdopted` recorded and stop the pid's watch — the
  shim falls back to the real executable in that pid, unmanaged, or exits when strict — then answer `ack`.
- **Survive your own restart**: persist what `onAdopted` gave you with `processStartedAt(processId)`, and re-attach only
  a pid whose start time still matches — a reused pid is not your agent.
- **Name a staging root** (`createAgentRuntime({ staging: { root } })`, an absolute directory you keep across your
  restarts, outside the system temp directory). An adapter writes the files a launch needs into a directory — Claude's
  settings, its staged forwarder and its briefing files — and the agent reads some of them again for as long as it
  runs: Claude execs its forwarder on every command hook. Under the system temp directory §3's cleaner fact holds for
  them too, so an agent that runs for days loses them under it. With a root, the runtime makes each run's directory,
  `<root>/<runtimeRunId>` (0700), just before the adapter launches or prepares the run, and removes it when the run is
  marked terminal: an exit, a plain `dispose`, a failed launch, a cancelled or expired preparation. It keeps it on
  `dispose({ detach: true })`, and an attached run's directory goes when that run ends. After a restart, once you have
  attached what you kept, call `runtime.sweepStaging({ keep })` with every run your own records still hold live, read
  from those records: it removes everything else under the root, an agent that died while you were down included, and
  always keeps the runs and preparations the runtime itself holds. Without a root, adapters stage in the system temp
  directory, which serves only runs that end within the cleaner's three days.

### Background cache prewarming

`prewarmTerminalAgents` is exported from `@vibefield/puppeteer-runtime`. Both terminal hosts use this
helper; provider-specific cache work remains in adapters. Call it without awaiting it on the pane's
creation path, once launchers are available and when a new terminal opens. Hosts may pass an already
filtered `providers` list so an installed but unoffered agent is never warmed.

```ts
void prewarmTerminalAgents({
  runtime,
  providers: offeredLaunchProviders,
  defaults: paneProfileDefaults,
  profileIds: selectedPaneProfileIds,
  available: executableIsInstalled,
}).catch(() => undefined);
```

Explicit pane account ids override stored pane defaults. A provider with no pane binding uses
`runtime.prewarm(providerId, null)`: native invocation environment, without consulting the managed-spawn
default profile set. Calling `runtime.prewarm(providerId)` directly still warms the managed-spawn default.
The runtime coalesces concurrent calls per provider/account, throttles successful warming for 60 seconds,
retries after failure, and aborts outstanding work on disposal. Unsupported providers are a no-op.
The helper never starts a session or a model turn, and one provider's failure does not stop another.

### Measuring startup

The opt-in native Codex benchmark lives in `packages/adapter-codex/bench`. It measures private
app-server creation through observer readiness, which is one stage of a typed terminal launch.
It does **not** measure the shell, gateway, TUI initialization, renderer, or physical presentation.

```sh
CODEX_STARTUP_LIVE=1 \
CODEX_STARTUP_SAMPLES=12 \
CODEX_STARTUP_BASELINE=<commit-before-change> \
CODEX_STARTUP_CACHE=prewarmed \
CODEX_STARTUP_OUT=/absolute/path/startup.json \
pnpm --filter @vibefield/puppeteer-adapter-codex bench:startup
```

This uses the installed CLI and its native account/cache. Each sample creates an empty thread,
never sends a model turn, and archives that thread before disposing the observer and private server.
Set `CODEX_STARTUP_PHASE=server` to isolate spawn-to-bound-endpoint readiness; that mode creates
no threads and its archive flag is therefore false. The default `observer` phase creates and archives
threads. The CLI is `codex` by default (`CODEX_STARTUP_EXECUTABLE` overrides it); thread cwd defaults to the
user home (`CODEX_STARTUP_CWD` overrides it). No protocol payloads, credentials or conversation text
are written. Retained native disk cache is explicitly **not cache-cold**. `prewarmed` warms that cache
before each sample, outside the measured interval; `existing` leaves it alone.

The baseline and unchanged null arm load the observer and app-server process module from the chosen
Git revision; other dependencies are shared with the current tree. This comparison is valid when
those shared dependencies have compatible behavior. One warmup is recorded and excluded. Raw rows,
per-method timings, source hashes, CLI/host versions, load, failures and cleanup outcomes accompany
nearest-rank p50/p95 and paired comparisons. A difference below the p95 absolute baseline/null
variation is reported as unresolved. Small samples do not establish a tail improvement.

`CODEX_STARTUP_CATALOG_DELAY_MS` injects a delay into delivery of `model/list` replies. Use it for a
labeled fault-injection experiment, never as a native latency result. Display names are optional
metadata: observer readiness does not await them. A late catalog enriches current model claims only,
without restoring stale identities, replaying usage, or publishing after transport closure/disposal.
Fresh owned threads avoid empty history/context-log reads; resumed or externally discovered threads
retain their history replay barrier. Native empty-inject materialization remains required before a
fresh thread can be resumed. The app-server is ready when its startup banner names its loopback address.
On a Unix socket (`appServerTransport: 'unix'`), server stderr activity checks whether the socket actually
exists; the 50 ms polling fallback still covers silent startup. No startup polling or socket checks
continue after readiness. A 10 ms polling experiment did not resolve a gain above its native null
control, so it was not retained.

## 10. Limits

- **POSIX only.** The shim needs `execve`; a Windows host does not intercept. The shim's own walk needs a `ps` that
  prints `lstart` (procps and the BSDs do; BusyBox does not — there the walk finds no shell, and the launch runs).
- **Exec failure recovery depends on the host's runtime.** The shim checks that the executable exists, is a file,
  and has execute permission before calling `execve`, so it can report those failures and fall back or refuse.
  Node 22.18 aborts on a failure inside the system call, including an invalid binary or a filesystem race after those
  checks. [Node 26.1 changed those failures to catchable exceptions](https://nodejs.org/api/process.html#processexecvefile-args-env).
- **zsh only**, for now (§6).
- **Strict needs adapters that classify** (§7). An agent whose adapter does not gets no launcher from a strict host.
- **A strict host that is down still refuses in its own terminals.** The shim cannot ask an adapter what an invocation
  is — the grammar lives in the runtime, not in the shim — so while the host cannot answer, an interactive invocation in
  one of its terminals waits `retryMs` and is refused, a version query among them. Only a launch whose input or output
  is not a terminal runs at once.
- **Multiplexers** (§7): an agent inside tmux or screen in one of the host's terminals runs unmanaged.
- **The pid is self-asserted** (§8): the host's `resolveTerminal` is the whole binding.
- **A cut request is classified as it was cut** (§2). Past 256 arguments the adapter reads the first 256, so a
  one-shot whose mode flag comes after them reads as a session, and a strict host refuses it in its own terminals. A
  cut session is refused whatever was cut, an allow-listed variable's value among them, in the words for arguments
  too long to carry.
- **A slow preparation outlives the shim's patience.** The shim waits 28 s for an answer. If a preparation takes longer,
  the shim gives up — falling back, or refusing when strict — while the host may still adopt; a fallen-back pid then
  runs the real executable under a record that receives no events until it exits. Keep preparation well inside the
  bound.
- **Every intercepted command pays the shim's start.** The bundle is about 640 KB, mostly Core's schemas and zod;
  measure it against the bare executable on your hardware before saying anything about how it feels. A strict shim
  that cannot reach its host also reads the whole process table, once.
