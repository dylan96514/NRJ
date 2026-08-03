# PROGRESS.md — NRJ Build Ledger

> Any fresh Claude Code session: read CLAUDE.md first, then this file. Continue from the
> current issue. Update this file after every completed issue. Dylan signs off each phase
> by changing its status to ✅ APPROVED.

## Status

**Current phase:** Phase 1 — Streaming transcript pipeline + ASR bake-off
**Current issue:** P1 issues complete (P1-1…P1-9) — ⏸ awaiting Dylan's phase-end ✅ manual verification (real Korean call + real English call, live streaming, glossary spellings)

| Phase | Status |
|---|---|
| P0 — Audio capture spike | ✅ APPROVED (2026-07-23) |
| P1 — Streaming transcript + ASR bake-off | 🔶 issues complete, UNVERIFIED — Dylan verifies on his next real Korean + English calls (not blocking) |
| P2 — Calendar + popup | ⬜ not started |
| P3 — Summary + attendee memory + library | ⬜ not started |
| P4 — MCP server | ⬜ not started |

## Decisions log

| # | Decision | Choice | Date |
|---|---|---|---|
| D1 | Mixed-mode ASR: does Soniox pass the bake-off? | ✅ **Soniox WINS mixed mode** (Dylan). Evidence (six-leg bake-off vs reference scripts, full detail in local fixtures/bakeoff/RESULTS.md): on mixed.wav Soniox kept the entire KR↔EN code-switching structure intact — all numbers/dates correct, ~6/8 English spans right, 4 word-level errors + a garbled opener — while the rtzr `ko` fallback transliterated every English span into nonsense and corrupted adjacent dates. Routing: mixed → soniox (registry.ts); rtzr stays the MANUAL fallback (still accepts `mixed`). | 2026-07-23 |
| D2 | ko mode after bake-off | ✅ RTZR stays (Dylan) — despite Soniox winning 43명/분기 on the noisy Korean fixture; logged as a revisit-with-live-evidence item, not a change. | 2026-07-23 |
| D3 | Number rendering | ✅ Digits everywhere (Dylan): RTZR `use_itn=true`, Deepgram `numerals=true` (smart_format stays off). Matches how Dylan writes his own scripts; both flips live-validated (3200만원/12%; 48000 dollars/3.2 percent). Narrow, deliberate exception to the no-normalization rule — value fidelity is unchanged, only orthography. | 2026-07-23 |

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

Issue plan (per Dylan's sequencing guidance, 2026-07-23):
- [x] P1-1: Electron + TypeScript scaffold (2026-07-23). Built: `src/main/helper/frames.ts`
      (incremental FrameParser, validation rules ported 1:1 from verify-p0-smoke.mjs —
      tag∈{0x01,0x02}, length >0/even/≤1MB; corrupt stream latches failed → owner SIGKILLs,
      no resync on the data plane), `stderr.ts` (INFO/WARN/ERR protocol + Settings deep-link
      extraction + StringDecoder line splitter — safe for UTF-8/Korean split mid-chunk),
      `capture.ts` (CaptureProcess: spawn/frame/log/exit events, graceful SIGTERM→SIGKILL
      stop, permissionDenied classification, spawn-failure handling), `env.ts` (Zod schema,
      empty-string = absent, key names only ever logged), minimal `index.ts` (--smoke flag).
      Auto-decisions: (a) tsc-only build, NO bundler/forge — renderer bundling decided at
      P1-8 when a renderer exists; (b) ESM throughout (`"type": "module"`, module Node16,
      Electron 43 supports ESM main); (c) vitest as test runner; (d) strict + 
      noUncheckedIndexedAccess/noImplicitOverride/noUnused*; (e) tests/helpers/fake-capture.mjs
      test double speaks the full helper protocol so permission/corrupt/spawn-fail paths are
      unit-tested without TCC. Verified: `make verify-p1` green = swift build + tsc build +
      typecheck(src+tests) + 25 vitest tests + smoke (REAL binary through the compiled TS
      pipeline: mic 31 frames ~3.09s, system 149 frames ~2.98s non-silent, stderr parsed,
      clean stop; then `electron . --smoke` boot check).
- [x] P1-2: `AsrProvider` interface + `--from-file` playback (2026-07-23). Built:
      `src/main/asr/provider.ts` (LangMode, AsrSegmentEvent {channel,text,isFinal,tStartMs,
      tEndMs}, AsrSession with segment/status/error events + `gaps` for unrecoverable
      stretches — reconnect-with-backoff and never-lose-audio are stated as BINDING contract
      terms on the interface, not later hardening), `src/main/audio/file-source.ts`
      (readPcmWav: chunk-walking RIFF parser validating PCM/mono/16kHz/16-bit;
      FileAudioSource: emits the same PcmFrame shape as CaptureProcess at 100ms cadence,
      wall-clock-scheduled so drift never accumulates; `speed` multiplier for fast tests;
      missing file rejects with ENOENT — fixtures absent on fresh clones), `src/main/asr/
      pipe.ts` (pipeAudio: the source-agnostic seam — live capture and fixture playback are
      interchangeable upstream of any provider). Auto-decisions: (a) fixture WAV impersonates
      the MIC channel by default (fixtures are Dylan's voice), `channel` option for system;
      (b) session `gaps` API chosen over silent drop or hard fail for ASR-down stretches —
      powers the batch re-transcription offer CLAUDE.md requires; (c) no CLI runner yet —
      it lands with the first real provider (P1-3) since there's nothing to run against.
      Verified: build + typecheck + 39 vitest tests green (14 new: WAV validation matrix,
      byte-exact replay incl. partial tail frame, realtime pacing bound, early stop, ENOENT,
      pipeAudio channel attribution).
- [x] P1-3: `deepgram.ts` (English) — first real provider (2026-07-23). Built:
      `src/main/asr/socket.ts` — the SHARED per-channel machinery all providers ride on:
      reconnect w/ exponential backoff + jitter (base 500ms, cap 15s, unlimited until stop;
      HTTP 400/401/403 on upgrade = fatal, no retry storm), bounded never-lose-audio buffer
      (5 min/channel; overflow + never-flushed audio recorded as COALESCED `gaps`, never
      silently dropped), meeting-time accounting (provider timestamps reset per reconnected
      socket → each socket gets a meeting-ms base = first byte it hears; toMeetingMs() maps).
      `src/main/asr/deepgram.ts` — nova-3, `language=en`, linear16/16k, interim_results,
      punctuate=true; Zod-validated Results messages; empty-transcript interims skipped;
      malformed messages logged + dropped (a provider bug must not end a meeting).
      `scripts/run-asr.mjs` — the bake-off CLI: fixture → real provider, interims to stderr,
      finals + assembled transcript to stdout; SKIPs cleanly when fixtures absent.
      Auto-decisions: (a) `ws` package over Node's native WebSocket (native can't set the
      Authorization header Deepgram needs); (b) smart_format/numerals OFF — they rewrite
      "forty eight thousand" → "$48,000", violating verbatim; punctuation only;
      (c) keyterm query param wired now (repeatable), formal glossary plumbing lands P1-6;
      (d) no KeepAlive messages — capture streams continuous PCM (silence included) so the
      socket never idles; noted in case a future pause feature changes this; (e) 401 fatal
      is reported ONCE per session, not per channel. API shape verified against live docs
      (developers.deepgram.com) not memory. Verified: 46 vitest tests green (7 new against
      a mock WS server: params/auth, ms mapping, reconnect + buffered-drain + timestamp
      offset, gap coalescing, 401 fatal, CloseStream flush) + LIVE run: english.wav through
      real Deepgram at 2x → accurate transcript, sane timestamps, clean stop, zero gaps.
- [x] P1-4: `rtzr.ts` (Korean; mixed fallback pending D1) (2026-07-23). Protocol verified
      against developers.rtzr.ai (not memory): JWT via form-encoded POST /v1/authenticate
      (expire_at unix-secs), WS /v1/transcribe:streaming with Bearer auth, binary PCM in,
      `{seq,start_at,duration,final,alternatives}` out (ms per-socket), text "EOS" to flush+
      close. Built on the shared ChannelSocket (extended to allow ASYNC buildUrl/buildHeaders
      — token fetch happens inside the retry loop: transient auth-endpoint failures (5xx/
      network) back off and retry, credential rejections (400/401/403) throw FatalSocketError
      → fatal once). RtzrAuth: one cached JWT shared by both channel sockets, refreshed 60s
      before expiry, concurrent fetches deduped. Auto-decisions: (a) model_name=sommers_ko
      (best Korean CER; only model with keyword boosting); (b) use_itn=FALSE — ITN rewrites
      spoken numbers to digits, same verbatim rule as Deepgram's numerals=off; ⚠ flagged for
      bake-off: Dylan may prefer ITN readability — flip is one param; (c) use_punctuation=
      true, disfluency/profanity filters off (verbatim); (d) domain left at default CALL
      (both NRJ channels are close-talk/VoIP-like, not far-field room mics) — revisit at
      bake-off if accuracy disappoints; (e) sanitizeRtzrKeywords enforces documented limits
      (Korean phonetics required, ≤20 chars, no ','/':' [wire syntax], max 100) by SKIPPING
      invalid terms with a warning — a rejected connection (H0001) would kill the channel,
      worse than one unboosted term. RTZR docs do NOT document a max streaming session
      duration (hard problem #6): reconnect+buffer covers any server-side cap seamlessly;
      watch for it in real meetings. Keyword boosting mechanism+limits documented here for
      P1-6. Mock infra extracted to tests/helpers/mock-ws.ts (shared with deepgram tests).
      Verified: 57 vitest tests green (11 new: keyword sanitization, token cache/refresh/
      dedupe, Bearer+params per channel, ms mapping, fatal-vs-transient auth, EOS flush) +
      LIVE run: korean.wav through real RTZR at 2x → Korean transcript streamed, sane
      timestamps, clean stop, zero gaps.
- [x] P1-5: `soniox.ts` (mixed-mode candidate) (2026-07-23). Protocol verified against
      soniox.com/docs: single WS (stt-rt.soniox.com), auth+config as FIRST text message
      (api_key, model stt-rt-v5, audio_format pcm_s16le/16k/1ch, language_hints ['ko','en'],
      context.terms for boosting — budget ~8k tokens/10k chars, enforced with a char budget
      + warning), binary PCM after config; token-stream responses (finals arrive exactly
      once, non-finals are a rolling hypothesis → mapped to the same final/interim segment
      semantics as the other providers, ms = min start/max end of the batch, '<end>'/'<fin>'
      markers filtered); empty frame = flush + {"finished":true} + close. In-stream errors:
      400/401/402 fatal (once); 413 = the documented 300-MIN SESSION CAP (hard problem #6)
      → handled as seamless rollover via new ChannelSocket.resetConnection() (terminate →
      normal reconnect; config re-sent on the fresh socket; audio buffers across, zero
      loss — covered by test); 429/5xx also roll over. Verified: 63 vitest tests green
      (6 new). LIVE run result: connect + config + auth all work against the real service,
      but the account is BLOCKED — `402: Organization balance exhausted` (fatal path fired
      exactly as designed, gap recorded). ⚠ ACTION FOR DYLAN: add funds / enable autopay at
      soniox.com before P1-9 — the D1 bake-off needs Soniox live.
- [x] P1-6: Glossary v1 — `context.ts` (2026-07-23). parseGlossary/loadGlossary (missing
      file = normal fresh-install state → empty + warn), boostTerms, buildCorrectionRules +
      correctFinalText. COLUMN CONVENTION established (matches the existing seed): col 1 =
      canonical (usually Latin); col 2's first Hangul entry = canonical Korean spelling;
      every other col-2 entry = mis-hearing; "(annotations)" stripped for matching.
      Boosting = CANONICAL FORMS ONLY (term + Korean canonical) — boosting "cacao" would
      encourage the exact output we're preventing. Per-provider mechanisms + limits (all
      verified against provider docs, enforced in code):
      | provider | mechanism | limits | enforcement |
      |---|---|---|---|
      | deepgram | `keyterm` query param (nova-3) | ≤100 terms | sanitizeDeepgramKeyterms: Hangul-only terms dropped silently (en model), cap warned |
      | rtzr | `keywords` query param (sommers_ko) | Korean phonetics, ≤20 chars, ≤100, ','/':' reserved | sanitizeRtzrKeywords (P1-4): invalid skipped w/ warning |
      | soniox | `context.terms` in config msg | ~8k tokens/10k chars total | char budget w/ warning |
      Correction pass (hard problem #8) is conservative BY CONSTRUCTION: exact-token only
      (Latin: no [A-Za-z0-9] neighbors; Hangul: lookarounds block any adjacent Hangul, so
      "카카오에서" is never touched — missed fix > wrong fix); mis-heard alt maps to the
      canonical IN ITS OWN SCRIPT (cacao→Kakao, 클라우드→클로드, kaka오→카카오 — transcript
      language never changes); alts that ARE canonical forms elsewhere, or claimed by two
      entries with different targets, are never rewritten; every substitution returned for
      MANDATORY logging by the caller. ⚠ Known accepted risk: a standalone real word listed
      as an alt (클라우드 = "cloud") WILL be corrected when it appears alone — Dylan curates
      the glossary; the audit log makes it visible. run-asr.mjs now loads a glossary
      (--glossary, default docs/glossary-seed.md) for boosting + corrections, logging each
      substitution. Verified: 75 vitest tests green (12 new) + live RTZR run with seed
      glossary boosting (keywords accepted, no connection rejection).
- [x] P1-7: SQLite persistence (2026-07-23). `src/main/db.ts` (NrjDb over better-sqlite3,
      WAL + foreign_keys): meetings/segments exactly per CLAUDE.md schema with CHECK
      constraints on lang_mode and speaker; FTS5 virtual tables over segments.text AND
      meetings.summary_md, content-linked with insert/update/delete triggers so rows are
      searchable the moment they land (summary re-save replaces the indexed copy — no stale
      dupes). `src/main/session.ts`: TranscriptRecorder (finals ONLY → correctFinalText →
      channelToSpeaker mic=me/system=them → insert; every substitution logged) — the full
      session manager arrives P2. Auto-decisions: (a) FTS tokenizer = TRIGRAM, not
      unicode61 — Korean agglutination means "카카오에서" is one unicode61 token and a
      카카오 query would MISS it; trigram gives substring matching for both scripts. Cost:
      trigram needs ≥3-char queries, so search() falls back to LIKE scans for 1–2 char
      queries (딜런, 리즈) — fine at personal-archive scale; (b) is_final column always 1
      (interims never persisted, column kept for schema fidelity); (c) timestamps as ISO
      8601 UTC TEXT. ⚠ Electron ABI caveat for later: better-sqlite3 is compiled for
      system Node (tests/CLI run fine); when db.ts is first used INSIDE Electron (P2),
      run `npx @electron/rebuild -f -w better-sqlite3` (or add electron-rebuild postinstall).
      Verified: 84 vitest tests green (9 new: schema idempotency, round-trips, CHECK
      rejections, trigram Korean-inside-token search, LIKE fallback, summary re-index,
      recorder correction+speaker mapping, interim exclusion).
- [x] P1-8: Bare transcript window (2026-07-23). me = right/green, them = left/grey;
      interims render as one dimmed/italic replaceable bubble per channel until the final
      lands (append); status strip on top (connected/reconnecting/failed + permission deep
      link on TCC denial). Renderer is fully locked down: contextIsolation + sandbox + CSP,
      one-way IPC main→renderer (segments/status only — no keys, no Node), preload is
      sandboxed CJS (src/preload/transcript.cts → dist .cjs; type-only import from the ESM
      shared types needs the TS 'resolution-mode' import attribute). Sends queue until
      did-finish-load so early segments are never dropped. index.ts gained real modes:
      --smoke (now END-TO-END: window + fake segments + renderer ACK over IPC before SMOKE
      OK), --demo-file <wav> (fixture → full pipeline → live window; optional --db to
      persist), --live (real mic+system capture → window — NOTE: first run inside Electron
      needs its own TCC grants, separate from the terminal's; the window surfaces the
      Settings deep link). Provider construction/routing extracted to asr/registry.ts
      (mixed → soniox candidate until D1) and run-asr.mjs refactored onto it, so the
      bake-off CLI exercises exactly what the app runs. Auto-decisions: (a) still NO
      bundler — plain tsc + one html copy in npm build; renderer is vanilla DOM (~100
      lines), revisit only if the meeting-library UI (P3) outgrows it; (b) DOM lib added
      to the single tsconfig (pragmatic; main code doesn't use DOM globals); (c) window is
      docked top-right, normal frame for now — frameless/always-on-top styling belongs to
      the P2 popup work. Verified: full `make verify-p1` green (swift build + tsc +
      typecheck + 84 tests + real-binary pipeline smoke + electron window smoke w/ ack).
- [x] P1-9: ASR bake-off — COMPLETE (2026-07-23; decisions D1–D3 recorded above). Ran every runnable leg at
      realtime with seed-glossary boosting; outputs + observations in
      `fixtures/bakeoff/RESULTS.md` (LOCAL-ONLY — dir gitignored; transcripts are Dylan's
      voice, repo is public). Ran: korean/rtzr (solid under cafe noise, phonetic numbers
      per use_itn=false), english/deepgram (clean except the noise-floor opener),
      mixed/rtzr-fallback (English stretches mangle into phonetic Korean — the known gap,
      D1's motivation, now demonstrated). BLOCKED: all soniox legs (402 balance — the
      D1-deciding data). Reference scripts provided by Dylan 2026-07-23 → written to
      `fixtures/scripts/{korean,english,mixed}.md` (gitignore extended to cover the dir —
      verified with git check-ignore BEFORE any commit; scripts carry the same content as
      the audio) and RESULTS.md regenerated as a true side-by-side with per-fixture delta
      tables. Headline deltas: english/deepgram word-perfect vs script (plus one
      hallucinated noise-floor opener not present in the reference); korean/rtzr good with
      2 real word errors (마흔세→마흔 천, 분기→봉기) + garbled opener; mixed/rtzr-fallback
      destroys EVERY code-switched English span (Revenue는→브라드미는, which is a good
      sign→멋친 새겼다) and drags adjacent dates down — fallback ceiling now quantified.
      NOTE for the ITN call: Dylan's own reference scripts write numbers as DIGITS
      (12퍼센트), while use_itn=false yields phonetic words — evidence toward flipping ITN
      on. SONIOX UNBLOCKED (Dylan funded, 2026-07-23): first pass exposed a real bug in
      OUR soniox segment assembly — Soniox marks word continuation via token-leading
      spaces, and final batches ending mid-word got bogus spaces injected ("증 가했습니다",
      "convers ion"). Root-caused and fixed in soniox.ts (trailing partial word carried
      into the next final batch; flushed on the finished frame; 60-char safety valve;
      carried-word timestamps approximate to their originating batch). All three soniox
      legs re-ran clean; full six-leg matrix + per-fixture delta tables in RESULTS.md.
      Headline: mixed/soniox keeps the entire code-switching structure intact (all
      numbers/dates correct; 4 word-level errors + garbled opener) vs the rtzr fallback
      destroying every English span — plus soniox beat rtzr on the two Korean-fixture
      errors (43명, 분기) while dropping the opener. All providers fumble the first ~2s
      (warm-up) — pre-roll padding noted as a cheap P2 candidate. Known limitation logged:
      on reconnect/rollover, audio already sent but not yet processed by the provider
      (typically <2s tail) is neither re-sent nor gap-recorded — future hardening would
      track provider progress acks (soniox: final_audio_proc_ms) and re-send from there.
      Closed out with Dylan's calls 2026-07-23: D1 soniox wins mixed (routing comments
      updated — registry already routed mixed→soniox as candidate, now decided); D2 rtzr
      keeps ko (Soniox competitiveness parked as a revisit item); D3 digits everywhere
      (use_itn=true / numerals=true, both live-validated). 84 tests green after the flips.

## Deferrals / parking lot
- Mic/window-polling detection for ad-hoc calls (cut from v1)
- Calendar support beyond Google (n/a for now)
- ko-mode provider: Soniox was competitive with RTZR on the noisy Korean fixture
  (won 마흔세 명→43명 and 분기 where RTZR erred; lost the opener). Dylan's call
  (D2): RTZR stays — revisit ONLY with live-meeting evidence, not fixture data.
- Session-start warm-up: all three providers fumbled the first ~2s of fixtures;
  if real meetings show the same, consider pre-roll padding at session start (P2).
- Reconnect tail loss: audio sent but not yet processed by a provider at socket
  death (<~2s) is neither re-sent nor gap-recorded; hardening would track
  provider progress acks (soniox: final_audio_proc_ms) and re-send from there.
- better-sqlite3 Electron ABI: rebuild needed before db.ts runs inside Electron (P2).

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
