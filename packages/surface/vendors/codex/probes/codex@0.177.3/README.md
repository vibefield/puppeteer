# Codex 0.177.3 on Linux x64

These probes ran on 2026-12-12 against the extracted GitHub release package, with throwaway homes.
The model evidence records the executable, companion, package and source digests. See findings C10.

- The root and resume help files are the Linux executable's stdout with trailing whitespace
  removed. The Apple and Windows desktop command is conditional in the tagged source.
- The parse and config probes ran with `PUPPETEER_CODEX_BIN` set to the package executable,
  `PUPPETEER_CODEX_VERSION=0.177.3` and temporary homes outside the system temporary directory.
  `parse-results.json` concatenates the two JSON arrays under `probes`, parse first. The original 184
  cases match the previous release's input sets. Five additional parse cases cover the removed
  commands, the credential helper and cloud flags.
- The three runtime probes use `--version 0.177.3 --package-root <extracted-package>` and the output
  path as the final argument. They use a loopback Responses provider. Their projections retain
  only synthetic file contents, byte counts, hashes or typed errors.
- The broader interactive invocation and macOS authentication probes were not repeated.
