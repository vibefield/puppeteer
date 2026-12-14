# Antigravity 1.5.30 writer schema

On 2026-12-12 the official Linux x64 archive matched its GitHub release
SHA-256. In a disposable home with `AGY_CLI_DISABLE_AUTO_UPDATE=true` the
binary printed `1.5.30` and the [CLI help](../../../../../adapter-antigravity/src/launch/__fixtures__/antigravity-help-1.5.30.txt).
The six selected protobuf message shapes match 1.4.12. This extraction
does not establish store layout, transcript behavior, or TUI support.

To repeat from the repository root with protobuf 7.36.2 installed, pass
the extracted executable to the static extractor.

```sh
python3 packages/surface/vendors/antigravity/census/extract-writer.py \
  --binary ./antigravity --version 1.5.30 \
  --sha256 54665b3dac7445b08a0c2807e6db12de03ff5872e3d3adb59f8a0a8b1ead9c78 \
  --output /tmp/antigravity-writer-1.5.30
```

The Rosetta farm ran in an isolated Linux container with networking disabled,
a loopback mock provider and the executable digest above. To rebuild the
inventory, use a disposable checkout of Rosetta at
`a9f256ac806c794d226a0b10709741ab66a8719a`, set the Antigravity pin and
surveyed version to 1.5.30 and copy the extracted `writer.json` into
`groundtruth/antigravity/sources/1.5.30.writer.json`. Rebuild the canonical
inventory with the controlled captures before importing it into Puppeteer.
