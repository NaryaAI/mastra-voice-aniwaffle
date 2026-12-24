import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import { MastraVoice } from '@mastra/core/voice';
import { AniwaffleError, openSpeechStream, request, type Connection } from './api.js';
import { BUILT_IN_VOICES, builtInLanguage, toVoiceId, type AniwaffleSpeaker } from './voices.js';

export { AniwaffleError, type AniwaffleSpeaker };

/** https://aniwaffle.com/docs/models */
export type AniwaffleModel =
  | 'waffle:0.1-flash-preview'
  | 'waffle:0.1-preview'
  | 'waffle:0.1-stereo-preview'
  | (string & {});

const NATIVE_FORMATS = ['pcm_24000', 'pcm_44100', 'pcm_48000', 'aac_44100_128'] as const;

/** Aniwaffle can send these while it is still generating. */
export type AniwaffleStreamFormat = (typeof NATIVE_FORMATS)[number];

export type AniwaffleOutputFormat = 'mp3' | 'wav' | AniwaffleStreamFormat;

export interface AniwaffleVoiceConfig {
  speechModel?: {
    /** @default 'waffle:0.1-flash-preview' */
    name?: AniwaffleModel;
    /** @default process.env.ANIWAFFLE_API_KEY */
    apiKey?: string;
    /** `https://jp.aniwaffle.com/v1` is closer to listeners in Japan. @default 'https://aniwaffle.com/v1' */
    baseURL?: string;
  };
  /** @default 'Kohana' */
  speaker?: AniwaffleSpeaker;
}

export type AniwaffleSpeakOptions = {
  speaker?: AniwaffleSpeaker;
  model?: AniwaffleModel;
} & (
  | {
      stream?: false;
      /** @default 'mp3' */
      outputFormat?: AniwaffleOutputFormat;
    }
  | {
      /**
       * Get the first audio sooner. The rest arrives at about the speed it is
       * spoken, so leave this off when you need the whole line at once.
       */
      stream: true;
      /** @default 'pcm_24000' */
      outputFormat?: AniwaffleStreamFormat;
    }
);

export interface AniwaffleVoiceInfo {
  voiceId: string;
  name: string;
  /** The voice's main language. Only known for built-in voices. */
  language?: string;
  /** Whether audio made with this voice may be used commercially: `allowed`, `prohibited` or `unspecified`. */
  commercialUse?: string;
}

export class AniwaffleVoice extends MastraVoice {
  private readonly baseURL: string;

  constructor({ speechModel, speaker }: AniwaffleVoiceConfig = {}) {
    const apiKey = speechModel?.apiKey ?? process.env.ANIWAFFLE_API_KEY;
    if (!apiKey) {
      throw new Error('ANIWAFFLE_API_KEY is not set. Create a key at https://aniwaffle.com/app/keys');
    }
    super({
      speechModel: { name: speechModel?.name ?? 'waffle:0.1-flash-preview', apiKey },
      speaker: speaker ?? 'Kohana',
    });
    this.baseURL = (speechModel?.baseURL ?? 'https://aniwaffle.com/v1').replace(/\/+$/, '');
  }

  /** Converts text to speech. A text stream is read to its end first. */
  override async speak(
    input: string | NodeJS.ReadableStream,
    options: AniwaffleSpeakOptions = {},
  ): Promise<NodeJS.ReadableStream> {
    const text = typeof input === 'string' ? input : await readText(input);
    if (!text.trim()) throw new Error('Input text is empty');

    const model = options.model ?? this.speechModel!.name;
    const voice = toVoiceId(options.speaker ?? this.speaker!);
    const outputFormat = options.outputFormat ?? (options.stream ? 'pcm_24000' : 'mp3');
    const isNative = (NATIVE_FORMATS as readonly string[]).includes(outputFormat);

    if (options.stream) {
      if (!isNative) {
        throw new Error(`Aniwaffle cannot stream ${outputFormat}. Use one of: ${NATIVE_FORMATS.join(', ')}.`);
      }
      return openSpeechStream(this.connection, { model, voice_id: voice, output_format: outputFormat }, text);
    }

    // Only the OpenAI-compatible endpoint has MP3 and WAV, and it answers any format it does not know with WAV.
    if (!isNative && outputFormat !== 'mp3' && outputFormat !== 'wav') {
      throw new Error(`Aniwaffle has no output format "${outputFormat}". Use one of: mp3, wav, ${NATIVE_FORMATS.join(', ')}.`);
    }
    const response = isNative
      ? await request(this.connection, '/tts', { model, voice_id: voice, text, output_format: outputFormat })
      : await request(this.connection, '/audio/speech', { model, voice, input: text, response_format: outputFormat });
    return Readable.fromWeb(response.body as ReadableStream);
  }

  /** Lists the workspace's Aniwaffle voices. Without an answer from Aniwaffle, lists the built-in ones. */
  override async getSpeakers(): Promise<AniwaffleVoiceInfo[]> {
    try {
      const response = await request(this.connection, '/voices');
      const { voices } = (await response.json()) as {
        voices: { id: string; name: string; output_formats?: string[]; commercial_use?: string }[];
      };
      return voices
        // Some workspaces also list voices of other providers, which the Waffle models cannot speak with.
        .filter(voice => voice.output_formats?.includes('pcm_48000'))
        .map(({ id, name, commercial_use }) => ({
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

  private get connection(): Connection {
    return { baseURL: this.baseURL, apiKey: this.speechModel!.apiKey! };
  }
}

async function readText(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}
