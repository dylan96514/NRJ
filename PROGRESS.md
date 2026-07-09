# PROGRESS.md — NRJ Build Ledger

> Any fresh Claude Code session: read CLAUDE.md first, then this file. Continue from the
> current issue. Update this file after every completed issue. Dylan signs off each phase
> by changing its status to ✅ APPROVED.

## Status

**Current phase:** Phase 0 — Audio capture spike
**Current issue:** P0-1 (not started)

| Phase | Status |
|---|---|
| P0 — Audio capture spike | 🔨 in progress |
| P1 — Streaming transcript + ASR bake-off | ⬜ not started |
| P2 — Calendar + popup | ⬜ not started |
| P3 — Summary + attendee memory + library | ⬜ not started |
| P4 — MCP server | ⬜ not started |

## Decisions log

| # | Decision | Choice | Date |
|---|---|---|---|
| D1 | Mixed-mode ASR: does Soniox pass the bake-off? | ⏳ pending P1 | — |

## Issue log

### Phase 0
- [ ] P0-1: Swift CLI skeleton — capture mic via AVAudioEngine, write framed PCM to stdout
- [ ] P0-2: Add system audio via ScreenCaptureKit as second tagged channel
- [ ] P0-3: Permission handling — request flow + denial fallback (open System Settings)
- [ ] P0-4: `--to-wav` debug flag; record the 3 fixtures into `fixtures/` (Korean, English, mixed)
- [ ] P0-✅ Dylan verification: YouTube + voice → two separate audible .wav files

### Phase 1
_(issues defined when phase starts)_

## Deferrals / parking lot
- Mic/window-polling detection for ad-hoc calls (cut from v1)
- Calendar support beyond Google (n/a for now)

## Notes for future sessions
_(anything a fresh session must know that isn't in CLAUDE.md)_
