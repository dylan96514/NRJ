# Granola Product Teardown — Build Reference

PASTE HERE: the full "Granola Product Teardown: Build Reference for a Korean-Language
Personal Clone" report from the Claude research chat (July 2026).

Key facts NRJ relies on until pasted:
- Granola is Electron; captures system audio (ScreenCaptureKit) + mic locally, no bot,
  no audio stored (NRJ deliberately DOES store audio locally)
- macOS bundles system-audio access under the "Screen & System Audio Recording" permission
- Transcript panel: me = green/right, them = grey/left
- Auto-stop signals: call app closed, scheduled end, 15 min silence
- Known Granola failure modes NRJ fixes: no audio playback, no raw transcript editing,
  back-to-back meeting merging, weak Korean support
