# voice-bridge

A voice-to-voice AI agent. Speak into your phone, get a spoken response back.

Wires together speech-to-text, an LLM agent, and text-to-speech into a single push-to-talk web interface. Uses Claude Haiku to dynamically select TTS voice style based on conversation context.

```
Mic (PCM) → listen (STT) → OpenClaw (LLM) → Haiku (voice style) → speak (TTS) → Playback
```

## Requirements

- [Bun](https://bun.sh)
- [speak](https://github.com/sparkyclawcodes/speak) server running on port 9800
- [listen](https://github.com/sparkyclawcodes/listen) server running on port 9801
- [OpenClaw](https://github.com/openclaw) agent configured locally
- [Claude Code](https://claude.ai/claude-code) CLI (`claude` command) for voice style inference

## Install

```bash
git clone https://github.com/sparkyclawcodes/voice-bridge.git
cd voice-bridge
bun install
```

## Usage

Start the speak and listen servers first:

```bash
speak --help   # auto-starts speak-server on port 9800
listen --help  # auto-starts listen-server on port 9801
```

Then run the bridge:

```bash
bun run server.ts
```

Open `http://localhost:3000` in a browser. Tap the button to record, tap again to send. The pipeline transcribes your speech, sends it to the LLM agent, picks a voice style, generates speech, and plays it back.

### Remote access (phone)

For HTTPS access (required for mic on mobile browsers), use Tailscale serve:

```bash
tailscale serve --bg 3000
```

## How it works

1. **Record** — Browser captures 16kHz mono PCM via ScriptProcessor
2. **Transcribe** — Raw PCM streamed to listen's WebSocket endpoint
3. **Think** — Transcript sent to OpenClaw agent
4. **Style** — Claude Haiku picks a TTS voice instruction (e.g. "warm and friendly") from conversation context
5. **Speak** — Agent response + style sent to speak's REST endpoint, full WAV returned
6. **Play** — WAV decoded and played via Web Audio API

## License

MIT
