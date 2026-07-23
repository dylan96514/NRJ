# NRJ build/verify targets. Each phase gets a verify-pN aggregate target.

.PHONY: verify-p0 build-audio test-audio smoke-audio \
        verify-p1 build-ts typecheck test-ts smoke-p1

verify-p1: build-audio build-ts typecheck test-ts smoke-p1

build-ts:
	npm run build

typecheck:
	npm run typecheck

test-ts:
	npm test

# Real audio-capture binary through the compiled TS pipeline (~3s, afplay for
# the 0x02 channel) + an Electron boot check. Same TCC needs as smoke-audio.
smoke-p1: build-audio build-ts
	node scripts/verify-p1-smoke.mjs

verify-p0: build-audio test-audio smoke-audio

build-audio:
	cd helpers/AudioCapture && swift build

test-audio:
	cd helpers/AudioCapture && swift test

# Runs mic + system audio for ~3s and plays a short sound (afplay) to prove the
# 0x02 channel. Needs Microphone AND Screen & System Audio Recording permission
# for the terminal running this (the latter: System Settings + terminal relaunch).
smoke-audio: build-audio
	node scripts/verify-p0-smoke.mjs
