# NRJ build/verify targets. Each phase gets a verify-pN aggregate target.

.PHONY: verify-p0 build-audio test-audio smoke-audio

verify-p0: build-audio test-audio smoke-audio

build-audio:
	cd helpers/AudioCapture && swift build

test-audio:
	cd helpers/AudioCapture && swift test

# Runs the real mic for ~3s; needs mic permission on this machine.
smoke-audio: build-audio
	node scripts/verify-p0-smoke.mjs
