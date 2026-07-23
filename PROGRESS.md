# PROGRESS.md — NRJ Build Ledger

> Any fresh Claude Code session: read CLAUDE.md first, then this file. Continue from the
> current issue. Update this file after every completed issue. Dylan signs off each phase
> by changing its status to ✅ APPROVED.

## Status

**Current phase:** Phase 1 — Streaming transcript pipeline + ASR bake-off
**Current issue:** P1 issue list not yet defined (phase starting)

| Phase | Status |
|---|---|
| P0 — Audio capture spike | ✅ APPROVED (2026-07-23) |
| P1 — Streaming transcript + ASR bake-off | 🔨 in progress |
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
      - [x] `--to-wav <prefix>` on the binary (2026-07-09): mirrors each channel to
            <prefix>-mic.wav / <prefix>-system.wav (16kHz mono s16le, header patched
            on finish) while the framed stdout stream flows unchanged. Implemented as
            a FrameWriter `tee` on the writer thread, so the WAV sees exactly the
            frames the stream consumer saw (drops excluded from both alike); sinks
            finalized on SIGINT/SIGTERM and on writer failure. Auto-decisions:
            (a) flag on the Swift binary, not a Node demux script — no Node dep for
            the phase-end manual check, and a WAV sink is still "capture + frame +
            write", not business logic; (b) fixed latent FrameWriter race at root:
            finish() could return while the final popped frame was still being
            written/teed (now tracked as in-flight) — pre-existing bug, would have
            truncated tails under unlucky timing; (c) FLIPPED .gitignore: removed
            `!fixtures/*.wav` (fixtures were slated to be committed — repo is public
            and fixtures are Dylan's voice, so now NO .wav is ever committed;
            committed fixtures/README.md documents the expected local-only files).
            Downstream: P1 bake-off tooling must degrade gracefully when fixtures
            are absent (fresh clones won't have them). Verified: `make verify-p0`
            green — 15 unit tests (+3 WavFileWriter incl. AVAudioFile read-back,
            +1 tee ordering), smoke now runs --to-wav on every pass and requires
            the WAV data chunks to byte-match the streamed payloads per channel.
      - [x] Record the 3 fixtures (Dylan, manual, 2026-07-23): korean.wav,
            english.wav, mixed.wav recorded and verified by ear. NOTE: cafe
            background noise present but speech clearly audible — kept
            deliberately as a realistic condition for the P1 bake-off (providers
            will face noise in real meetings too).
- [x] P0-✅ Dylan verification (2026-07-23): /tmp/p0check while YouTube played +
      speaking — mic and system channels cleanly separate (voice on mic, YouTube
      on system). Phase 0 signed off.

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
