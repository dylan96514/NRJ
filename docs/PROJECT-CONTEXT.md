# NRJ (Nurungji / 누룽지) — Project Context

> Purpose of this file: project knowledge for the Claude.ai Project where Dylan manages NRJ.
> Pair it with CLAUDE.md (the authoritative build spec). When they conflict, CLAUDE.md wins.

## What NRJ is

Dylan's personal (not commercial) macOS menu-bar app for meeting transcription — a
radically-scoped Granola clone for bilingual Korean/English meetings. Built solo with
Claude Code, working manually (no multi-agent setup): one session at a time, plan mode,
SMALL CHANGE approach (one numbered issue at a time, 2–3 lettered options for non-trivial
decisions, recommended option first, ask before proceeding).

## Core loop

Google Calendar event detected → floating popup appears ~1 min before the meeting →
one click starts bot-free capture (system audio + mic via a Swift helper) → live verbatim
transcript (Korean, English, or mixed — never translated) → on meeting end, Claude API
writes an **English summary** (Korean proper nouns kept in Korean script) → everything
stored locally (SQLite + audio kept for replay) → Phase 4 exposes it all to Claude via a
local MCP server.

## Stack (locked decisions)

- Electron + TypeScript (strict, no `any`, Zod on external payloads); Swift CLI helper for
  audio only (ScreenCaptureKit system audio + AVAudioEngine mic → framed 16kHz PCM on stdout)
- ASR behind one `AsrProvider` interface, per-meeting language mode chosen on the popup:
  `ko` → RTZR (Return Zero), `en` → Deepgram nova-3, `mixed` → Soniox (pending Phase 1
  bake-off; fallback RTZR ko)
- Summaries: Claude API (`claude-sonnet-4-6`)
- Storage: SQLite (better-sqlite3) + .wav files; FTS5 search over transcripts and summaries
- Personal context: `glossary.md` (term | alt spellings/mis-hearings | note) injected into
  ASR keyword boosting, the summarizer prompt, and served over MCP — the "Kakao, not cacao"
  system. Canonical spellings: Kakao, Scafold (one F), MLV, NRJ.
- Attendee memory: summarizer includes summaries of the last 3 meetings sharing an attendee
  (context only — every new claim must come from the current transcript)

## Build phases & status

- P0 — Audio capture spike (Swift helper, permissions, record 3 fixture files) ← CURRENT
- P1 — Streaming transcript pipeline + three-provider ASR bake-off + glossary v1
- P2 — Google Calendar OAuth + edge popup + recording pill + auto-stop
- P3 — English summary + attendee memory + library UI (summary top, transcript below,
  audio seek) + glossary editor
- P4 — MCP server (list_meetings, get_meeting, search_transcripts, get_meetings_with,
  get_glossary)

Live status lives in the repo's PROGRESS.md — paste its current state into new chats when
asking for help mid-build.

## Explicitly out of scope (do not suggest)

Notes editor / enhance mechanic, in-app chatbot, templates/folders/sharing/accounts,
Windows/mobile, cloud storage, transcript translation, mic/window-polling detection.

## Known hard problems being tracked

KR↔EN code-switching (industry gap; Soniox bake-off decides), Screen-Recording permission UX,
calendar edge cases (declines, overlaps, KR↔US timezones), back-to-back meetings, echo/bleed
(headphones assumed), ASR session-duration limits, Korean→English summarization drift,
glossary over-correction (false substitution worse than a miss).

## How to help Dylan in this Project

Typical asks: debugging pipeline issues (PCM framing, WebSocket reconnects — trace root
cause before patching), writing/refining the summarizer prompt, ASR provider comparisons,
Swift/ScreenCaptureKit questions, phase planning. Assume the CLAUDE.md conventions apply
to all code discussed here.
