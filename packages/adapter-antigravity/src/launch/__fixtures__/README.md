# antigravity invocation grammar evidence

Captured 2026-12-12 from Antigravity 1.5.30 for Linux x64 using
`--version` and `--help`. These fixtures describe the command parser, not session
state inferred from terminal text. Machine-specific diagnostics are omitted;
trailing whitespace is normalized.
The bidirectional option and command census checks each public spelling against
the grammar table. The matrix separately checks classification and mapping.

The release [artifact identity](../../../../surface/vendors/antigravity/references/antigravity@1.5.30/artifact.json) pins the executable. Probes of `--resume`, `-r` and `--settings` each required a value. `--remote-agent=bad` produced an invalid boolean diagnostic. The utility shortcuts below were rechecked with 1.5.30.

The older `parse-probes.json` records 1.2.12 read-only parser
probes with an isolated home and no model prompts submitted. Raw `--help`, `-h`,
and `--version` tokens are recognized before parsing, even as a would-be value or
after `--`. `--model=--help` is not that raw utility token. `-v` is not a version
alias. `--print`/`--prompt` consumes one value, including an option-looking value;
`--prompt-interactive` remains interactive and is refused.

Correction (2026-09-28): these exact help/version entry shortcuts are not
boolean parser options. A bounded native `--version=true` probe with an empty
temporary home entered terminal UI setup instead of printing the version and
exiting; `--help=true` exited with a help-pattern error. The shortcuts live only
in the exact-token entry check, so inline spellings cannot earn passthrough.
Other actual boolean options retain their native equals syntax.

References:

- https://antigravity.google/docs/cli/headless/
- https://antigravity.google/docs/cli/reference/

The normalizer preserves the existing managed launch subset. Remaining
interactive options are explicit refusals, never silently dropped. This grammar
evidence does not promote the Surface/support ledger's adapter version.
