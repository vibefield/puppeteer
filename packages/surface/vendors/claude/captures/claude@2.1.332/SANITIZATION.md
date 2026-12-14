# Claude Code 2.1.332 capture sanitization

The Linux x64 census completed at 2026-12-12T19:28:00Z. All ten modes ran in the repository's network-deny sandbox.
The proof in `sandbox.json` shows loopback as the only interface and no attempted external requests.
The released artifact's SHA-256 was `a2df1f41bb00250992926420d0063f89b127cb81abdd284dbefb80c50ff1d026`.

The Claude sanitizer retained hook fields and types, replacing private values and identifiers.
The interactive lane used a disposable project skill with an inline echo command.
Raw hook carriers, status callbacks, transcripts and diagnostics stay in the ignored capture tree.
