# Aniwaffle voice for Mastra

[Aniwaffle](https://aniwaffle.com) text-to-speech for [Mastra](https://mastra.ai) agents: anime-style character voices in English and Japanese that act out tags such as `<happy>…</happy>` and `[laughing]`.

## Install

You need Node.js 22.13 or later, a [Mastra](https://mastra.ai/docs) project with `@mastra/core` 1.91 or later, and an [Aniwaffle API key](https://aniwaffle.com/app/keys).

```bash
npm install @aniwaffle/mastra-voice
```

Add your keys to `.env`. The agent below writes its answers with an OpenAI model. For another model, change `model` and use that provider's key.

```bash
ANIWAFFLE_API_KEY=awp_...
OPENAI_API_KEY=sk-...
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
  timeouts: { firstAudio: 30_000, idle: 30_000 }, // milliseconds, see below
});
```

`ANIWAFFLE_API_KEY` is only sent to `https://aniwaffle.com` and `https://jp.aniwaffle.com`. With any other `baseURL`, such as your own proxy, set `apiKey` too.

`speak(text, options)` takes these for one call:

| Option | Values |
| --- | --- |
| `speaker` | The name of a [built-in voice](https://aniwaffle.com/docs/voices), such as `Kohana` (default), or the ID of a voice from [`getSpeakers()`](#list-voices) |
| `model` | `waffle:0.1-flash-preview` (default), `waffle:0.1-preview` (stronger acting) or `waffle:0.1-stereo-preview` (two channels, position tags) |
| `outputFormat` | `mp3` (default), `wav`, `aac_44100_128`, `pcm_24000`, `pcm_44100` or `pcm_48000`. The stereo model has no AAC. PCM is 16-bit without a header. |
| `stream` | `true` for live playback, see below |
| `abortSignal` | An `AbortSignal` that stops the request and the audio |

Direct the voice with [tags](https://aniwaffle.com/docs/emotion-tags) in the text. Links keep only their words, and a `<think>` block at the start of an answer is left out. Any other `[`, `<` or `\` is spoken as text.

`speak()` also takes a Node.js stream of text. It reads the text to its end before the speech starts.

## Stream

With `stream: true` the first audio arrives while the rest is still being generated. The rest follows at about the speed it is spoken, so use it to play a line live, not to save a file.

```ts
const audio = await voice.speak('Welcome back! I missed you.', { stream: true });
for await (const chunk of audio) {
  // 16-bit mono PCM at 24 kHz
}
```

`outputFormat` can be a PCM format (default `pcm_24000`) or `aac_44100_128`. Call `audio.destroy()` to stop the speech. Read the audio as it arrives: the stream fails when more than 64 MB are waiting.

## List voices

```ts
const voices = await voice.getSpeakers();
// [{ voiceId: 'builtin_voice_068', name: 'Kohana', language: 'ja', commercialUse: 'allowed' }, ...]
```

The list has the voices of your workspace that work with Aniwaffle's models. `commercialUse` says whether audio made with that voice may be used commercially. Check it before you switch from Kohana. If the list cannot be loaded, you get the built-in voices without `commercialUse`, and the reason is in the log.

## Good to know

- A failed request throws an `AniwaffleError`. Its message is the reason Aniwaffle gives, and Mastra Studio shows it. If Aniwaffle sent an [error code](https://aniwaffle.com/docs/errors), it is in `code`. `retryable` says whether a new attempt can help.
- A call fails when the first audio takes longer than `timeouts.firstAudio`: 30 seconds with `stream: true`, otherwise 120 seconds, because a file arrives only when all of it is ready. It also fails when the audio then stops for longer than `timeouts.idle`, 30 seconds.
- The Free plan accepts 500 characters per request and paid plans 20,000. Ask the agent for short answers, or split long text at sentence ends.
- Aniwaffle receives the text, the names of the voice, model and format, your key, and the name and version of this package. See its [privacy policy](https://aniwaffle.com/privacy).
- Aniwaffle has no speech recognition, so `listen()` throws. To listen as well, use this voice as the `output` of a [`CompositeVoice`](https://mastra.ai/reference/voice/composite-voice).

## Development

```bash
npm install
npm test
npm run type-check
npm pack
```

[BSD-2-Clause](LICENSE)
