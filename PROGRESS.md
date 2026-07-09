# PROGRESS.md — NRJ Build Ledger

> Any fresh Claude Code session: read CLAUDE.md first, then this file. Continue from the
> current issue. Update this file after every completed issue. Dylan signs off each phase
> by changing its status to ✅ APPROVED.

## Status

**Current phase:** Phase 0 — Audio capture spike
**Current issue:** P0-4 (next up)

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
- [x] P0-1: Swift CLI skeleton — capture mic via AVAudioEngine, write framed PCM to stdout
      (2026-07-09; `helpers/AudioCapture/` SPM package: AudioCaptureCore lib + audio-capture bin.
      Frame = 1-byte tag + UInt32 **little-endian** length + 16kHz mono s16le payload, ~100ms
      cadence. Tap at native format → AVAudioConverter. Bounded writer thread (drop-oldest)
      keeps the audio callback off blocking stdout. stderr protocol: `INFO/WARN/ERR <code>: …`.
      `make verify-p0` = build + 7 unit tests + 3s live-mic smoke)
- [x] P0-2: Add system audio via ScreenCaptureKit as second tagged channel
      - [x] SampleBufferPcm: CMSampleBuffer→AVAudioPCMBuffer extraction helper + 4 unit tests
            (2026-07-09; copies via CMSampleBufferCopyPCMDataIntoAudioBufferList, rejects
            non-linear-PCM, nil on zero frames. Downsampler is built per stream from the
            ACTUAL delivered format — SCStream is asked for 16k/1ch but not trusted)
      - [x] SystemAudioCapture (SCStream, audio-only: no .screen output, 2×2/1fps video,
            excludesCurrentProcessAudio=true) + main.swift wiring: two producers, one
            FrameWriter. New fail-loud codes: system_capture_permission (TCC, verified
            live: SCStreamError -3801 → ERR + exit 1, mic unaffected),
            system_capture_start_failed, system_capture_stopped (2026-07-09)
      - [x] Dual-channel smoke: verify-p0-smoke.mjs loops afplay during the 3s window,
            walks interleaved 0x01/0x02 frames per channel, requires 0x02 present AND
            non-silent; permission-shaped failures print the exact fix (2026-07-09)
      - [x] Green `make verify-p0` (2026-07-09, after Screen & System Audio Recording
            grant + terminal relaunch): 11 unit tests pass; smoke = mic 31 frames
            (~3.09s) + system 147 frames (~2.94s, non-silent), clean drain + exit.
- [x] P0-3: Permission handling — request flow + denial fallback
      (2026-07-09; Permissions.swift + main.swift startup reordered into one Task:
      mic TCC via AVCaptureDevice authorizationStatus/requestAccess BEFORE engine
      start — a denied mic doesn't error, it records silence, so denial is now fatal
      (`ERR mic_permission` + Settings deep link, exit 1). Screen-capture preflight
      (CGPreflightScreenCaptureAccess) is ADVISORY only — on macOS 15+ an
      audio-only grant can preflight false — so a negative logs WARN and proceeds;
      SCStream start stays the authoritative check, its denial message now carries
      the deep link too. Auto-decisions: (a) helper reports + exits, parent opens
      Settings — rejected having the CLI run `open` itself (UX policy in Swift,
      steals focus under Electron); (b) rejected relying on implicit prompts alone
      (silent mic data loss); (c) no CGRequestScreenCaptureAccess call — SCStream
      already surfaces the same one-time prompt, avoids a second dialog path.
      Verified: `make verify-p0` green through the new gated startup. Residual:
      mic-denial branch not live-tested — exercising it needs `tccutil reset
      Microphone` on the terminal, which would disrupt the existing grant; logic
      is a 4-case switch. System-denial branch was live-verified in P0-2 and is
      unchanged except message text.)
- [ ] P0-4: `--to-wav` debug flag; record the 3 fixtures into `fixtures/` (Korean, English, mixed)
- [ ] P0-✅ Dylan verification: YouTube + voice → two separate audible .wav files

### Phase 1
_(issues defined when phase starts)_

## Deferrals / parking lot
- Mic/window-polling detection for ad-hoc calls (cut from v1)
- Calendar support beyond Google (n/a for now)

## Notes for future sessions
- First mic access after (re)build pays TCC-grant + audio-HAL warm-up latency (~seconds of
  missing frames); the smoke test therefore starts its clock at the first received frame.
  The Electron session manager should expect the same on first spawn.
- Screen & System Audio Recording TCC has NO programmatic request API and is granted
  per HOST app: the terminal's grant does not cover the future Electron app — it will
  need its own grant (and likely a relaunch) on first run. Denial surfaces as
  SCStreamError -3801 → `ERR system_capture_permission:` + exit 1 (P0-3 adds the UX).
- SCStream is configured audio-only (no .screen output, 2×2 @1fps video); it's asked
  for 16kHz/1ch but the downsampler is built from the first buffer's actual format, so
  an OS that ignores the request still comes out right.
