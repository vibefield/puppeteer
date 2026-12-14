# Codex CLI grammar census fixtures

`codex --help` and `codex resume --help`, captured verbatim from the release named in the file name.
The 0.177.3 capture is from Linux x64. `invocation-grammar.test.ts` checks each option and subcommand
against `invocation-grammar.ts` in both directions, including names, arity and values. Hidden commands
cite their probes. The test also pins the exceptions for the macOS and Windows desktop command and
the legacy commands that older installations still need (Codex findings C10).

## Refreshing after a codex release

```sh
version=$(codex --version | awk '{print $2}')
codex --help > "codex-help-$version.txt"
codex resume --help > "codex-resume-help-$version.txt"
```

Then set `CODEX_GRAMMAR_VERSION` in `../invocation-grammar.ts` to `$version` and run
`TMPDIR=/tmp pnpm --filter @vibefield/puppeteer-adapter-codex test`. The census goes red with exactly the new and
changed options and subcommands. Class each new row on evidence (the probes and their record are under
`packages/surface/vendors/codex/probes/codex@<version>/`), then delete the previous release's two files.
