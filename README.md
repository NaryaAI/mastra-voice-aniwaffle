# Aniwaffle voice for Mastra

[Aniwaffle](https://aniwaffle.com) text-to-speech for [Mastra](https://mastra.ai) agents: anime-style character voices that act out tags such as `<happy>…</happy>` and `[laughing]`.

## Install

You need Node.js 22.13 or later, a Mastra 1.x project and an [Aniwaffle API key](https://aniwaffle.com/app/keys).

```bash
npm install @aniwaffle/mastra-voice
```

Add your key to `.env`:

```bash
ANIWAFFLE_API_KEY=awp_...
```

## Give an agent a voice

```ts
import { Agent } from '@mastra/core/agent';
import { AniwaffleVoice } from '@aniwaffle/mastra-voice';

export const voice = new AniwaffleVoice({ speaker: 'Kohana' });

export const kohana = new Agent({
  id: 'kohana',
  name: 'Kohana',
  instructions: 'You run a small cafe. Answer in Japanese, in two short sentences. No Markdown.',
  model: 'openai/gpt-4o-mini',
  voice,
});
```

Add `kohana` to `agents` in `src/mastra/index.ts`. Run `npm run dev`, chat with the agent in Mastra Studio and select **Read aloud** under a reply.

## Save speech to a file

```ts
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';

const audio = await voice.speak('<happy>いらっしゃいませ！</happy>ご注文はお決まりですか？');
await pipeline(audio, createWriteStream('kohana.mp3'));
```

## Options

```ts
new AniwaffleVoice({
  speechModel: {
    name: 'waffle:0.1-preview',
    apiKey: process.env.MY_KEY, // default: ANIWAFFLE_API_KEY
    baseURL: 'https://jp.aniwaffle.com/v1', // for listeners in Japan
  },
  speaker: 'Miharu',
});
```

`speak(text, options)` takes these for one call:

| Option | Values |
| --- | --- |
| `speaker` | The name of a [built-in voice](https://aniwaffle.com/docs/voices), such as `Kohana` (default), or any voice ID of your workspace |
| `model` | `waffle:0.1-flash-preview` (default), `waffle:0.1-preview` (stronger acting) or `waffle:0.1-stereo-preview` (two channels, position tags) |
| `outputFormat` | `mp3` (default), `wav`, `aac_44100_128`, `pcm_24000`, `pcm_44100` or `pcm_48000`. The stereo model has no AAC. PCM is 16-bit without a header. |
| `stream` | `true` for live playback, see below |

Direct the voice with [tags](https://aniwaffle.com/docs/emotion-tags) in the text.

## Stream

With `stream: true` the first audio arrives while the rest is still being generated. The rest follows at about the speed it is spoken, so use it to play a line live, not to save a file.

```ts
const audio = await voice.speak('おかえりなさい！', { stream: true });
for await (const chunk of audio) {
  // 16-bit mono PCM at 24 kHz
}
```

`outputFormat` can be a PCM format (default `pcm_24000`) or `aac_44100_128`. Call `audio.destroy()` to stop the speech.

## List voices

```ts
const voices = await voice.getSpeakers();
// [{ voiceId: 'builtin_voice_068', name: 'Kohana', language: 'ja', commercialUse: 'allowed' }, ...]
```

`commercialUse` says whether audio made with that voice may be used commercially. Check it before you switch from Kohana. If the list cannot be loaded, you get the built-in voices without it, and the reason is in the log.

## Good to know

- A refused request throws an `AniwaffleError`. Its message is the reason Aniwaffle gives, and `code` is one of these [error codes](https://aniwaffle.com/docs/errors). Mastra Studio shows the message.
- The Free plan accepts 500 characters per request and paid plans 20,000. Ask the agent for short answers, or split long text at sentence ends.
- Aniwaffle has no speech recognition, so `listen()` throws. To listen as well, use this voice as the `output` of a [`CompositeVoice`](https://mastra.ai/reference/voice/composite-voice).

## Development

```bash
npm install
npm test
npm run type-check
npm pack
```

[BSD-2-Clause](LICENSE)
