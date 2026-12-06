---
name: musicgen
description: Generate music via BlockRun's music API. Trigger when the user asks to generate, compose, create or make a song, track, beat, jingle, soundtrack or instrumental.
triggers:
  - "blockrun music"
  - "blockrun music generation"
  - "clawrouter music"
  - "generate music via blockrun"
  - "generate a song"
  - "make a song"
  - "ai music"
  - "make a beat"
  - "instrumental track"
  - "blockrun lyria"
  - "blockrun minimax music"
  - "blockrun elevenlabs music"
  - "x402 music generation"
  - "usdc music generation"
metadata: { "openclaw": { "emoji": "🎵", "requires": { "config": ["models.providers.blockrun"] } } }
---

# Music Generation

Generate a music track through ClawRouter. Payment is automatic via x402 (or account credit on an API key).

**Shortcuts:**

- OpenClaw's music tool: ClawRouter registers BlockRun as a music provider, defaulting to `minimax/music-2.5+`.
- HTTP: `POST http://localhost:8402/v1/audio/generations` (below).

---

## Generate a Track

```json
{
  "model": "google/lyria-3.5",
  "prompt": "lo-fi beat for a rainy afternoon, soft piano, vinyl crackle",
  "duration_seconds": 60
}
```

Optional fields: `lyrics` (string), `instrumental` (boolean), `duration_seconds` (integer, 5–240).

Response:

```json
{
  "created": 1741460000,
  "model": "google/lyria-3.5",
  "data": [{ "url": "http://localhost:8402/audio/1741460000-ab12cd34.mp3", "duration_seconds": 61 }]
}
```

ClawRouter downloads the track and rewrites `url` to a local file served from `http://localhost:8402/audio/` (stored under `~/.openclaw/blockrun/audio/`). Link it for the user: `[track](http://localhost:8402/audio/<file>.mp3)`.

**Generation takes up to about three minutes.** Use a client timeout of at least 200 seconds, and tell the user it is working rather than retrying: a retry is a second paid track.

### Model Selection

| Model                   | Length                                       | Lyrics | Billing    | Chains            |
| ----------------------- | -------------------------------------------- | ------ | ---------- | ----------------- |
| `minimax/music-2.5+`    | Full song, around three minutes (default)    | Yes    | Per track  | Base, Solana, Arc |
| `google/lyria-3.5`      | Roughly follows `duration_seconds`           | Yes    | Per track  | Base, Solana, Arc |
| `google/lyria-3-clip`   | Always 30 seconds                            | Yes    | Per track  | Base, Solana, Arc |
| `elevenlabs/music-v2.5` | Exactly `duration_seconds` (30 when omitted) | **No** | Per second | Base, Solana      |

- **Pick by the request:** a full song with words → MiniMax; a short loop or background bed → Lyria 3 Clip; an exact length (an intro, an ad slot) → ElevenLabs.
- **ElevenLabs takes no lyrics.** The gateway rejects a request with `lyrics` before any payment. For sung words, use MiniMax or Lyria.
- **ElevenLabs is billed per requested second**, so `duration_seconds: 240` costs eight times `30`. The flat-per-track models cost the same at any length.
- `minimax/music-2.5` (without the `+`) is retired; the gateway serves it as `music-2.5+`.

## Prices

Look them up live rather than from this file. Music rows in the catalog have `billing_mode` `per_track` (`per_track` + `transaction_fee`) or `per_second` (`per_second × seconds + transaction_fee`):

```bash
curl -s https://blockrun.ai/api/v1/models | jq '.data[] | select(.id | test("music|lyria")) | {id, billing_mode, pricing}'
```

The exact amount is quoted in the HTTP 402 challenge before anything is signed, so a call never settles above its quote. Human-readable rate card: https://blockrun.ai/pricing

## Errors

- `400` before payment: a field the model does not accept (lyrics on ElevenLabs, `duration_seconds` outside 5–240). Nothing is charged; fix the request.
- `402` with no wallet balance: fund the wallet (`/wallet`) or switch to an API key.
- If your client disconnects mid-generation, ClawRouter aborts the upstream call so the payment does not settle for a track nobody receives. A retry after that is a new paid request.
