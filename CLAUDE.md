# CLAUDE.md — Nurungji (누룽지 / "NRJ")

Personal bilingual (Korean/English) meeting transcription tool for macOS. Granola-inspired,
radically scoped down. Like nurungji itself: the good stuff left at the bottom of the pot
after the meeting is over.
Single user (Dylan). Not a business. Optimize for reliability and transcription accuracy,
not features.

## What this is

A menu-bar Mac app that:
1. **Watches Google Calendar** and shows a small floating popup on the right edge of the screen
   ~1 minute before a detected meeting starts (calendar is the trigger — NOT joining the call)
2. **One click** on the popup starts bot-free audio capture (system audio + microphone)
3. **Streams** a live transcript during the meeting, **verbatim in whichever language is spoken —
   Korean, English, or mixed** (Me vs Them, color-coded)
4. **Summarizes** the meeting **in English** when it ends (Claude API) — transcript stays verbatim,
   summary is English
5. **Knows Dylan's world**: a personal context glossary (people, companies, projects — e.g.
   "Kakao" = Dylan's employer, never "cacao") corrects ASR and grounds summaries; each summary
   also gets context from **past meetings with the same attendees**
6. **Stores** everything locally (SQLite + audio files) and **exposes it to Claude via a local
   MCP server** — so Claude can pull any meeting, search transcripts, and share NRJ's glossary

## What this is NOT (do not build these)

- ❌ No user notes editor, no "enhance" notes-merge mechanic
- ❌ No in-app chatbot / chat-with-meetings (Claude-via-MCP is the chat interface)
- ❌ No templates, folders, spaces, sharing, collaboration, accounts, multi-user auth
- ❌ No Windows/iOS/Android. macOS 14+ only.
- ❌ No cloud storage. Everything local except ASR/LLM/Calendar API calls.
- ❌ No translation of the transcript itself — the transcript is a faithful verbatim record
- ❌ No mic/window-polling auto-detection in v1 (calendar popup + manual start cover it;
    revisit only if ad-hoc calls become frequent)

If a feature isn't in the phase plan below, do not add it. Challenge scope creep — including Dylan's.

## Architecture

```
┌────────────────────────────────────────────────────────────┐
│ Electron app (TypeScript)                                   │
│                                                             │
│  main process                        renderer               │
│  ├── calendar.ts (Google Calendar) → ├── popup window       │
│  ├── session.ts                      │   (frameless, edge)  │
│  ├── asr/                            ├── transcript view    │
│  │   ├── provider.ts (interface)     ├── meeting list       │
│  │   ├── rtzr.ts    (Korean)         ├── summary view       │
│  │   ├── soniox.ts  (mixed KR/EN)    └── glossary editor    │
│  │   └── deepgram.ts (English)                              │
│  ├── context.ts (glossary load/inject)                      │
│  ├── summarizer.ts (Claude API + attendee memory)           │
│  ├── db.ts (SQLite via better-sqlite3)                      │
│  └── spawns ↓                                               │
└──────────┬──────────────────────────────────────────────────┘
           │ stdout: framed PCM (16kHz mono s16le, per-channel)
┌──────────┴───────────────┐        ┌──────────────────────────┐
│ audio-capture (Swift CLI)│        │ mcp-server/ (stdio)      │
│ helpers/AudioCapture/    │        │ reads same SQLite +      │
│ ScreenCaptureKit + mic   │        │ glossary → Claude apps   │
└──────────────────────────┘        └──────────────────────────┘
```

### Key decisions (locked — don't relitigate without Dylan's say-so)

| Decision | Choice | Why |
|---|---|---|
| Shell | Electron + TypeScript | Granola itself is Electron; Claude Code is most productive in TS |
| Audio | Separate Swift CLI helper, spawned as child process | Only ScreenCaptureKit/AVAudioEngine need native code (~200 LOC). Streams tagged PCM frames over stdout |
| Detection | Google Calendar polling (primary) + manual start from menu bar (fallback) | Dylan's meetings live on Google Calendar. Popup fires ~1 min before event start for events with 2+ attendees or a conferencing link |
| Language handling | Per-meeting **language mode**: `ko` / `en` / `mixed`, chosen on the popup (default inferred from event title + attendee domains, sticky per recurring event) | No provider does everything best; mode routes to the right ASR config |
| ASR — Korean mode | Return Zero (RTZR/VITO) streaming, `ko` | Best published Korean CER (5.91% avg AI-Hub benchmark) |
| ASR — English mode | Deepgram streaming, nova-3, `en` | Excellent English streaming |
| ASR — Mixed mode | Soniox streaming (claims automatic mid-sentence KR↔EN code-switching) — MUST be validated in the Phase 1 bake-off; fallback is RTZR `ko` (handles embedded English loanwords) | True KR/EN code-switching is the industry's open gap; Deepgram/AssemblyAI real-time code-switching does NOT include Korean |
| Provider interface | All three behind one `AsrProvider` interface | Swap without touching anything else |
| Speaker separation | Channel-based only: mic = "me", system = "them" | Free and reliable. No diarization in v1 |
| Summary LLM | Claude API, model `claude-sonnet-4-6` | Strong Korean comprehension → English output |
| Storage | SQLite (better-sqlite3) + audio as .wav files in app data dir | Queryable → MCP server is trivial. AUDIO IS KEPT (Granola's #1 complaint is that it isn't — ASR errors need verification by replay) |
| Personal context | `glossary.md` (editable in-app), injected into ASR keyword boosting + summarizer prompt + served over MCP | Fixes "Kakao → cacao"-class errors at every layer |

### Data model (SQLite)

```sql
meetings(id, started_at, ended_at, title, calendar_event_id, attendees_json,
         lang_mode, audio_path, summary_md)
segments(id, meeting_id, t_start_ms, t_end_ms, speaker, text, is_final)
-- speaker: 'me' | 'them'
-- segments.text: verbatim as spoken (Korean/English/mixed); meetings.summary_md: English
-- FTS5 virtual table over segments.text AND meetings.summary_md (bilingual search)
-- attendees_json: [{name, email}] from the calendar event — powers attendee memory
```

## Personal context system (the "Kakao, not cacao" layer)

A single human-editable file, `glossary.md`, stored in the app data dir and editable via a
minimal in-app editor (Settings → Glossary). Format — one entry per line:

```
Kakao | 카카오 | Dylan's employer; leading its incubator/ecosystem initiative. Never "cacao".
Scafold | 스캐폴드 | Dylan's startup (one F, never "Scaffold"): AI-native customer discovery canvas.
MLV | 엠엘브이 | MamLaViet Inc., Dylan's edtech company.
Liz | 리즈 | Dylan's girlfriend.
...
```

`term | Korean/alt spellings & common mis-hearings | one-line note`

Used in THREE places — implement all three:
1. **ASR keyword boosting** — pass terms + alt spellings to each provider's keyword/keyterm/
   vocabulary parameter (verify each provider's mechanism and limits during Phase 1; degrade
   gracefully if a provider lacks one)
2. **Summarizer prompt** — glossary is injected into the system prompt so the summary uses
   canonical spellings and correct referents
3. **MCP** — `get_glossary` tool serves it to Claude, so downstream chats share NRJ's vocabulary

Additionally, a **post-ASR correction pass** in `context.ts`: cheap string-level fixes on final
segments only (e.g. "cacao"/"카카오" mis-render → canonical form) driven by the alt-spellings
column. Conservative: only substitute on unambiguous matches; never rewrite meaning.

## Attendee memory (past chats with the same people)

When summarizing, `summarizer.ts` queries SQLite for the **last 3 meetings sharing ≥1 attendee
email** (or exact title match for recurring events) and includes their English summaries as
context, clearly delimited as background. Purpose: continuity ("last time they discussed X")
and consistent naming. Rules: background is context, NEVER a source of claims — every bullet in
the new summary must still be grounded in the current transcript. The summary may include a
short "Continuity" line (e.g. "Follow-up to the 6/30 meeting") when the link is explicit.

## Language rules (apply everywhere)

- **Transcript = verbatim, in the language spoken.** Korean meetings produce Korean text,
  English meetings English text, mixed meetings mixed text. Never translate, never normalize.
  Startup/VC code-switching ("런웨이", "onboarding", "리텐션") stays exactly as transcribed.
- **Summary = English**, written for downstream LLM consumption — BUT keep Korean proper nouns
  in Korean script with romanization on first mention where helpful, e.g. "김민준 (Kim Minjun)".
  Keep Korean-specific terms that lose meaning in translation (회식, 눈치) with a short gloss.
- Glossary spellings are canonical: if the glossary says "Scafold", the summary never says
  "Scaffold".
- Proper nouns not in the glossary: if ambiguous in the transcript, keep the transcript
  spelling; never guess a "corrected" name.
- Exact numbers, dates, amounts, currencies preserved exactly (₩ stays ₩).
- UI copy is bilingual-minimal: Korean fine for recording surfaces ("녹음 시작"), English fine
  for settings/dev surfaces. Don't agonize over this.
- Language mode is explicit per session; `ko` and `en` are sent explicitly to providers
  (no auto-detect in streaming except where a provider requires it, e.g. Soniox mixed mode).

## Summary spec (summarizer.ts)

Input: full ordered verbatim transcript (speaker-tagged) + meeting metadata (title, attendees,
duration, date, lang_mode) + glossary + attendee-memory background.
Output (English markdown, stored in `meetings.summary_md`):

```
## Summary          — 3-5 bullets: what this meeting was and what came of it
## Key discussion   — grouped by topic, concise bullets
## Decisions        — only if decisions were made; omit section otherwise
## Action items     — "- [ ] item (owner: X)" only if present; omit otherwise
```

Rules for the prompt: ground every bullet in the CURRENT transcript; background summaries are
context only; no invention; omit empty sections rather than padding; preserve exact
numbers/dates/amounts; glossary spellings are canonical; this summary will be consumed by other
LLMs via MCP, so favor concrete specifics over vague abstractions. Prompt lives in
`src/main/prompts/summary.ts` as a template literal — never inline it elsewhere.

## Environment / secrets

`.env` (gitignored), loaded in main process only — never expose keys to renderer:

```
GOOGLE_OAUTH_CLIENT_ID=      # Google Cloud project, Calendar API read-only scope
GOOGLE_OAUTH_CLIENT_SECRET=
RTZR_CLIENT_ID=
RTZR_CLIENT_SECRET=
SONIOX_API_KEY=              # mixed-mode candidate
DEEPGRAM_API_KEY=            # English mode
ANTHROPIC_API_KEY=
```

Google OAuth tokens stored in macOS Keychain, not on disk.

## Build phases

Work strictly in order. Each phase ends with automated checks (`make verify-pN`) plus a manual
verification Dylan performs before the next phase starts.

**Phase 0 — Riskiest spike first: audio capture**
- Swift CLI in `helpers/AudioCapture/`: capture system audio (ScreenCaptureKit) + mic
  (AVAudioEngine), downsample to 16kHz mono s16le, write framed to stdout
  (frame header: 1 byte channel tag `0x01` mic / `0x02` system + 4 bytes length)
- macOS permissions: Microphone + Screen & System Audio Recording (system audio is bundled
  under Screen Recording; handle denial with an "open System Settings" fallback, not a crash)
- Record 3 fixture files into `fixtures/`: Dylan speaking Korean, an English clip, a mixed
  KR/EN sample — these power every later automated check
- ✅ Dylan verifies: play a YouTube video + speak; dump both channels to .wav; both audible
  and separate

**Phase 1 — Streaming transcript pipeline + ASR bake-off**
- `AsrProvider` interface: `start(config) → stream of {channel, text, isFinal, tStart, tEnd}`
- Implement `rtzr.ts`, `deepgram.ts`, `soniox.ts`. One socket per channel (mic, system) so
  speaker attribution stays free. `--from-file` mode pipes fixtures through the full pipeline
- **Bake-off**: run all three fixtures through all applicable providers; Dylan judges accuracy
  by eye/ear. Decision recorded in PROGRESS.md: does Soniox earn mixed mode, or does RTZR `ko`
  remain the mixed fallback?
- Glossary v1: `context.ts` loads glossary.md, wires keyword boosting per provider + the
  post-ASR correction pass
- Persist final segments to SQLite; bare transcript window (me = right/green, them = left/grey)
- ✅ Dylan verifies: a real Korean call, a real English call, transcript streams live, glossary
  terms come out spelled right

**Phase 2 — Calendar + popup (the feature Dylan loves)**
- `calendar.ts`: Google Calendar OAuth (read-only), poll upcoming events every 60s
- Popup trigger: event with 2+ attendees OR a conferencing link, fires ~1 min before start.
  Frameless always-on-top popup at right screen edge: event title, attendee count, language-mode
  toggle (한 / EN / mix, default inferred, sticky per recurring event), "녹음 시작" button, dismiss
- Clicking starts a session (stores calendar_event_id + attendees_json) and swaps to a small
  recording pill (elapsed time, stop button, draggable)
- Manual fallback: "Start recording now" in the menu-bar menu for ad-hoc/uninvited calls
- Auto-stop: scheduled end + no audio, or 15 min silence, or manual stop
- Menu-bar icon: idle vs recording state, quick access to meeting list
- ✅ Dylan verifies: create a test calendar event; popup appears ~1 min before; one click starts
  capture; attendees are captured; auto-stop works

**Phase 3 — Summary + attendee memory + library UI**
- On session end: `summarizer.ts` → glossary + last-3-shared-attendee summaries → Claude API →
  save English summary_md
- Meeting list (date, title, attendees, duration) → detail view: English summary on top,
  verbatim transcript below, audio player wired to segment timestamps (click segment → seek)
- Settings → Glossary editor (add/edit entries without touching the file manually)
- ✅ Dylan verifies: end-to-end on a real meeting; summary is faithful, concrete, canonical
  spellings; a second meeting with the same person picks up continuity; audio seek works

**Phase 4 — MCP server (the endgame)**
- `mcp-server/` — separate small package, stdio transport, TypeScript SDK
  (`@modelcontextprotocol/sdk`), reads the same SQLite file + glossary
- Tools:
  - `list_meetings(from?, to?, attendee?, query?)`
  - `get_meeting(id)` — English summary + verbatim transcript
  - `search_transcripts(query)` — FTS5 over segments + summaries (Korean or English queries)
  - `get_meetings_with(person)` — attendee-based history
  - `get_glossary()` — NRJ's canonical vocabulary for downstream chats
- Register in Claude Code / Claude Desktop config so Claude can answer "what did we discuss in
  last week's Kakao meeting?" with real context — and spell everything correctly
- ✅ Dylan verifies: from Claude, ask about a real past meeting and a real person; answers are
  grounded and correctly spelled

## Working conventions (how Claude Code should operate in this repo)

- **One issue at a time**, numbered. Plan internally, then implement immediately — no
  waiting for approval on individual issues or option picks. Choose the option you would
  have recommended and proceed.
- **After each completed issue, post a SUMMARY OF CHANGES**: what was decided (including
  options considered and why the pick), what was built, files touched, test/verify status,
  and anything that deviates from CLAUDE.md or has downstream consequences. Keep it
  skimmable — Dylan stays in the loop by reading these, not by pre-approving.
- **Record every auto-taken decision and its rationale in PROGRESS.md** as before. The
  ledger must be complete enough that Dylan (or a fresh session) can audit any choice
  after the fact.
- **Still self-check before presenting**: run the current phase's `make verify-pN` target
  (or at minimum the build + existing tests) and re-read the diff against this file's
  conventions before posting the summary. Never present unverified work.
- **Exceptions that still pause for Dylan**: (1) phase-end verification — the ✅ manual
  checks remain his; (2) the Phase 1 ASR bake-off decision; (3) anything that would
  contradict a locked decision in CLAUDE.md or add scope — challenge it and wait, don't
  silently proceed.
- **Trace root cause before patching.** Never band-aid symptoms (especially the PCM pipeline
  and WebSocket reconnects — the two places bugs will hide).
- Plan before implementing anything that touches more than one module.
- **PROGRESS.md is the ledger**: current phase, issues done, bake-off decisions, verification
  status, deferrals. Update it every issue. Any fresh session reads CLAUDE.md + PROGRESS.md
  and continues without re-explanation. Dylan signs off phase completion there.
- TypeScript strict mode. No `any`. Zod-validate all external payloads (ASR messages, calendar
  responses, API responses).
- The renderer never sees API keys and never talks to ASR/LLM/Calendar directly — main process
  only, via IPC.
- Swift helper stays dumb: capture + frame + write. No business logic in Swift.
- Every ASR/network operation needs explicit failure handling: reconnect with backoff, and
  NEVER lose already-captured audio — if ASR dies mid-meeting, keep recording and offer batch
  re-transcription of the gap afterward.
- Commit per issue, imperative messages, reference the phase (e.g. `P2: calendar polling + popup trigger`).

## Known hard problems (budget extra care)

1. **ScreenCaptureKit permission UX** — system audio requires "Screen & System Audio Recording";
   denial states must be handled gracefully with guidance, not crashes.
2. **KR↔EN code-switching** — the industry's open gap. Mixed mode rests on the Soniox bake-off;
   if it fails, mixed defaults to RTZR `ko` and full-English stretches will degrade. Record the
   decision, don't paper over it.
3. **Calendar edge cases** — declined events, all-day events, overlapping meetings, events
   without conferencing links, timezone changes (Dylan travels KR ↔ US). Popup logic must
   handle all of these; when in doubt, show the popup and let Dylan dismiss.
4. **Back-to-back meetings** — sessions are bounded by calendar events, which helps; but a
   meeting running long into the next needs an explicit handoff (prompt: "next meeting started —
   split here?").
5. **Echo/bleed** — your own voice through speakers appears in the system channel. AirPods
   mostly solve it; README notes headphones assumed for v1.
6. **Provider session limits** — verify max streaming duration for RTZR/Soniox/Deepgram; if
   capped, implement seamless session rollover without dropping frames.
7. **Korean→English summarization drift** — translating while summarizing invites paraphrase
   errors. The prompt anchors on transcript specifics (names, numbers, quoted terms); Phase 3
   verification explicitly checks fidelity against the verbatim transcript.
8. **Glossary over-correction** — the post-ASR correction pass must be conservative; a false
   substitution is worse than a missed one. Unambiguous matches only, log every substitution.
