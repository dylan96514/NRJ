# fixtures/ — local-only audio test clips

The three ASR test fixtures live here **on Dylan's machine only** — they are his
voice and this repo is public, so `.gitignore` excludes every `*.wav` in the repo
(this README is the only committed file in the directory).

Expected files (16kHz mono s16le WAV, recorded via `audio-capture --to-wav`):

| File | Content |
|---|---|
| `korean.wav` | Dylan speaking Korean, ~30–60s |
| `english.wav` | An English clip, ~30–60s |
| `mixed.wav` | Dylan speaking mixed KR/EN (startup/VC code-switching), ~30–60s |

These power the Phase 1 ASR bake-off and later automated checks (`--from-file`
mode pipes them through the full pipeline). Any tooling that consumes them must
degrade gracefully when they're absent — a fresh clone will not have them.

Also local-only (gitignored, same privacy treatment — they carry the same
content as the audio):

- `scripts/` — the reference scripts Dylan read when recording each fixture
  (`korean.md`, `english.md`, `mixed.md`), the bake-off's ground truth
- `bakeoff/` — bake-off transcripts and the side-by-side RESULTS.md
