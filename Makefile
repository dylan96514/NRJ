# NRJ build/verify targets. Each phase gets a verify-pN aggregate target.

.PHONY: verify-p0 build-audio test-audio smoke-audio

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
