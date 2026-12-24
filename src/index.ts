import { Readable } from 'node:stream';
import { MastraVoice } from '@mastra/core/voice';
import { createConnection, fetchSpeech, listVoices, streamSpeech, type Connection, type Timeouts } from './api.js';
import { Call } from './call.js';
import { AniwaffleError } from './error.js';
import { Orders } from './orders.js';
import { toSpeechText } from './text.js';
import { BUILT_IN_VOICES, builtInLanguage, toVoiceId, type AniwaffleSpeaker } from './voices.js';

export { AniwaffleError, type AniwaffleSpeaker };

/** The names of https://aniwaffle.com/docs/models all start with `waffle:`. */
export type AniwaffleModel =
  | 'waffle:0.1-flash-preview'
  | 'waffle:0.1-preview'
  | 'waffle:0.1-stereo-preview'
  | (`waffle:${string}` & {});

/** Counted like `text.length`. Plans can have a lower limit, which the API then names. */
const MAX_TEXT_LENGTH = 20_000;
/** A whole file arrives only when all of it is ready, so its first audio takes longer than a stream's. */
const FILE_TIMEOUT = 120_000;
const DEFAULT_TIMEOUT = 30_000;

const NATIVE_FORMATS = ['pcm_24000', 'pcm_44100', 'pcm_48000', 'aac_44100_128'] as const;

/** Aniwaffle can send these while it is still generating. */
export type AniwaffleStreamFormat = (typeof NATIVE_FORMATS)[number];

export type AniwaffleOutputFormat = 'mp3' | 'wav' | AniwaffleStreamFormat;

export interface AniwaffleVoiceConfig {
  speechModel?: {
    /** @default 'waffle:0.1-flash-preview' */
    name?: AniwaffleModel | undefined;
    /** @default process.env.ANIWAFFLE_API_KEY */
    apiKey?: string | undefined;
    /**
     * `https://jp.aniwaffle.com/v1` is closer to listeners in Japan. Any other
     * address needs its own `apiKey`. @default 'https://aniwaffle.com/v1'
     */
    baseURL?: string | undefined;
  };
  /** @default 'Kohana' */
  speaker?: AniwaffleSpeaker | undefined;
  /** The longest waits in milliseconds. After them the call fails. */
  timeouts?: {
    /** From the request to the first audio. @default 30_000 with `stream: true`, otherwise 120_000 */
    firstAudio?: number | undefined;
    /** Between two pieces of audio, and for the voice list. @default 30_000 */
    idle?: number | undefined;
  };
}

export type AniwaffleSpeakOptions = {
  speaker?: AniwaffleSpeaker | undefined;
  model?: AniwaffleModel | undefined;
  /** Stops the request and the audio. */
  abortSignal?: AbortSignal | undefined;
} & (
  | {
      stream?: false | undefined;
      /** @default 'mp3' */
      outputFormat?: AniwaffleOutputFormat | undefined;
      /** A new one orders a new take of the same words. By default the voice remembers one per line. */
      idempotencyKey?: string | undefined;
    }
  | {
      /**
       * Get the first audio sooner. The rest arrives at about the speed it is
       * spoken, so leave this off when you need the whole line at once.
       */
      stream: true;
      /** @default 'pcm_24000' */
      outputFormat?: AniwaffleStreamFormat | undefined;
      idempotencyKey?: undefined;
    }
);

export interface AniwaffleVoiceInfo {
  voiceId: string;
  name: string;
  /** The voice's main language. Only known for built-in voices. */
  language?: string | undefined;
  /** Whether audio made with this voice may be used commercially: `allowed`, `prohibited` or `unspecified`. */
  commercialUse?: string | undefined;
}

export class AniwaffleVoice extends MastraVoice {
  // Private, so that printing or serializing the voice does not show the key.
  readonly #connection: Connection;
  readonly #orders = new Orders();
  readonly #timeouts: { firstAudio: number | undefined; idle: number };

  constructor({ speechModel, speaker, timeouts }: AniwaffleVoiceConfig = {}) {
    super({
      speechModel: { name: checkModel(speechModel?.name ?? 'waffle:0.1-flash-preview') },
      speaker: speaker ?? 'Kohana',
    });
    this.#connection = createConnection(speechModel?.baseURL, speechModel?.apiKey);
    this.#timeouts = {
      firstAudio: timeouts?.firstAudio === undefined ? undefined : checkTimeout(timeouts.firstAudio),
      idle: checkTimeout(timeouts?.idle ?? DEFAULT_TIMEOUT),
    };
  }

  /** Converts text to speech. A text stream is read to its end first. */
  override async speak(
    input: string | NodeJS.ReadableStream,
    options: AniwaffleSpeakOptions = {},
  ): Promise<Readable> {
    const model = checkModel(options.model ?? this.speechModel!.name);
    const voice = toVoiceId(options.speaker ?? this.speaker!);
    const outputFormat = options.outputFormat ?? (options.stream ? 'pcm_24000' : 'mp3');
    const isNative = (NATIVE_FORMATS as readonly string[]).includes(outputFormat);
    if (options.stream && !isNative) {
      throw new Error(`Aniwaffle cannot stream ${outputFormat}. Use one of: ${NATIVE_FORMATS.join(', ')}.`);
    }
    // Only the OpenAI-compatible endpoint has MP3 and WAV, and it answers any format it does not know with WAV.
    if (!isNative && outputFormat !== 'mp3' && outputFormat !== 'wav') {
      throw new Error(`Aniwaffle has no output format "${outputFormat}". Use one of: mp3, wav, ${NATIVE_FORMATS.join(', ')}.`);
    }
    const ownKey = options.idempotencyKey;
    // Mastra's server passes options on from JSON unchecked, so this can be anything.
    if (ownKey !== undefined && (typeof ownKey !== 'string' || options.stream || !/^[\x21-\x7e]{1,200}$/.test(ownKey))) {
      throw new Error('idempotencyKey must be a string of 1 to 200 ASCII characters without spaces. Omit it with stream: true.');
    }

    const call = new Call(options.abortSignal);
    try {
      const text = toSpeechText(await readText(input, call.signal));
      if (!text) throw new Error('Input text is empty, or only hidden thinking');

      const request = { model, voice_id: voice, output_format: outputFormat };
      const timeouts: Timeouts = {
        firstAudio: this.#timeouts.firstAudio ?? (options.stream ? DEFAULT_TIMEOUT : FILE_TIMEOUT),
        idle: this.#timeouts.idle,
      };
      if (options.stream) return await streamSpeech(this.#connection, call, timeouts, request, text);
      const path = isNative ? '/tts' : '/audio/speech';
      const body = isNative ? { ...request, text } : { model, voice, input: text, response_format: outputFormat };
      const key = ownKey ?? this.#orders.getKey(path, body);
      return await fetchSpeech(this.#connection, call, timeouts, path, body, key).catch(error => {
        if (error?.status !== 410) throw error;
        this.#orders.forget(key);
        const next = ownKey === undefined ? 'Speaking it again' : 'A new idempotencyKey';
        const message = `This line may already have been charged, but its recording is gone. ${next} orders a new one.`;
        throw new AniwaffleError(message, { ...error, retryable: false });
      });
    } catch (error) {
      call.end(error);
      throw error;
    }
  }

  /** Lists the workspace's Aniwaffle voices. Without an answer from Aniwaffle, lists the built-in ones. */
  override async getSpeakers(): Promise<AniwaffleVoiceInfo[]> {
    const call = new Call();
    call.wait(this.#timeouts.idle, 'Aniwaffle did not answer');
    try {
      const voices = await listVoices(this.#connection, call);
      return voices.map(({ id, name, commercial_use }) => ({
        voiceId: id,
        name,
        language: builtInLanguage(id),
        commercialUse: commercial_use,
      }));
    } catch (error) {
      // Mastra Studio reads aloud with the browser's own voice when this method
      // fails, which would hide the reason. speak() then reports it. Voices keep
      // Mastra's default logger, which only prints errors.
      this.logger.error(`Could not load the Aniwaffle voice list: ${(error as Error).message}`);
      return BUILT_IN_VOICES.map(voice => ({ ...voice }));
    } finally {
      call.end();
    }
  }

  override async getListener(): Promise<{ enabled: boolean }> {
    return { enabled: false };
  }

  override async listen(): Promise<never> {
    throw new Error(
      'Aniwaffle does not support speech recognition. Use another provider as the input of a CompositeVoice.',
    );
  }
}

/** One endpoint silently speaks with the workspace's default model when it does not know the name. */
function checkModel(name: string): string {
  if (/^waffle:./.test(name)) return name;
  throw new Error(`"${name}" is not an Aniwaffle model. The names start with "waffle:", such as waffle:0.1-flash-preview.`);
}

function checkTimeout(milliseconds: number): number {
  // setTimeout fires at once when the time is longer.
  if (milliseconds > 0 && milliseconds < 2 ** 31) return milliseconds;
  throw new Error('A timeout must be between 1 and 2147483647 milliseconds.');
}

function checkLength(text: string): string {
  if (text.length <= MAX_TEXT_LENGTH) return text;
  throw new Error('The text is longer than 20,000 characters, the most Aniwaffle takes at once. Split it at sentence ends.');
}

async function readText(input: string | NodeJS.ReadableStream, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  if (typeof input === 'string') return checkLength(input);

  const read = async () => {
    // A character can be split between two chunks.
    const decoder = new TextDecoder();
    let text = '';
    for await (const chunk of input) {
      signal.throwIfAborted();
      text = checkLength(text + (typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })));
    }
    return checkLength(text + decoder.decode());
  };
  // A paused stream can ignore `destroy` until its next chunk, which may never come. So the abort does not wait for it.
  const { promise: aborted, reject } = Promise.withResolvers<never>();
  const stop = () => {
    reject(signal.reason);
    (input as Partial<Readable>).destroy?.(signal.reason);
  };
  signal.addEventListener('abort', stop);
  return Promise.race([read(), aborted]).finally(() => signal.removeEventListener('abort', stop));
}
