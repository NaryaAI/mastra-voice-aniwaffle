import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough, Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { inspect } from 'node:util';
import { CompositeVoice } from '@mastra/core/voice';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { AniwaffleError, AniwaffleVoice, type AniwaffleSpeakOptions, type AniwaffleVoiceConfig } from '../src/index.js';
import { BUILT_IN_VOICES } from '../src/voices.js';

// A local copy of the API, so that the real fetch and WebSocket are used.
let baseURL: string;
let requests: { method: string; path: string; authorization?: string; body?: any }[];
let answer: (request: IncomingMessage, response: ServerResponse) => void;
let onStream: (socket: WebSocket, events: any[]) => void;
let acceptSockets: boolean;

const server = createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString();
  requests.push({
    method: request.method!,
    path: request.url!,
    authorization: request.headers.authorization,
    body: body ? JSON.parse(body) : undefined,
  });
  if (request.url === '/v1/tts/stream-tokens' && request.headers.authorization === 'Bearer test-key') {
    return json(response, 201, { token: 'one+time' });
  }
  // Without a key, the same line would be charged twice.
  if (/\/(speech|tts)$/.test(request.url!) && !request.headers['idempotency-key']) return json(response, 500, { detail: 'No key' });
  answer(request, response);
});
const sockets = new WebSocketServer({
  server,
  path: '/v1/tts/stream',
  // Without a call to `accept` the handshake never ends.
  verifyClient: (_: unknown, accept: (result: boolean) => void) => void (acceptSockets && accept(true)),
});
sockets.on('connection', (socket, request) => {
  requests.push({ method: 'WS', path: request.url! });
  const events: any[] = [];
  socket.on('message', data => {
    events.push(JSON.parse(String(data)));
    if (events.at(-1).event === 'stop') onStream(socket, events);
  });
});

const json = (response: ServerResponse, status: number, body: unknown) =>
  void response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
const charged = ' The audio sent so far may have been charged. Speaking the line again is a new order.';
const speech = (response: ServerResponse) => response.writeHead(200, { 'content-type': 'audio/mpeg' });
const send = (socket: WebSocket, event: unknown) => socket.send(JSON.stringify(event));
const audio = (text: string) => ({ event: 'audio', audio: Buffer.from(text).toString('base64') });
const read = async (stream: NodeJS.ReadableStream) => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString();
};
const createVoice = ({ speechModel, ...config }: AniwaffleVoiceConfig = {}) =>
  new AniwaffleVoice({ ...config, speechModel: { apiKey: 'test-key', baseURL, ...speechModel } });

const catchError = (action: () => unknown): Error => {
  try {
    action();
  } catch (error) {
    return error as Error;
  }
  throw new Error('Nothing was thrown');
};
/** Resolves when the package has closed the connection of a request to `answer`. */
const closed = (response: ServerResponse) => once(response, 'close');

beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterAll(() => {
  sockets.close();
  server.close();
  server.closeAllConnections();
});
beforeEach(() => {
  requests = [];
  answer = (_, response) => void speech(response).end('audio');
  onStream = () => {};
  acceptSockets = true;
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('constructor', () => {
  it('needs a key', () => {
    vi.stubEnv('ANIWAFFLE_API_KEY', '');
    expect(() => new AniwaffleVoice()).toThrow('ANIWAFFLE_API_KEY is not set');
  });

  it('sends ANIWAFFLE_API_KEY only to Aniwaffle', async () => {
    vi.stubEnv('ANIWAFFLE_API_KEY', 'env-key');
    const fetch = vi.fn(async (..._: Parameters<typeof globalThis.fetch>) => new Response('audio', { headers: { 'content-type': 'audio/mpeg' } }));
    vi.stubGlobal('fetch', fetch);
    for (const url of [undefined, 'https://aniwaffle.com/v1/', 'https://jp.aniwaffle.com/v1']) {
      await new AniwaffleVoice({ speechModel: { baseURL: url } }).speak('Hi');
      expect(new Headers(fetch.mock.lastCall![1]!.headers).get('authorization')).toBe('Bearer env-key');
    }
    expect(fetch.mock.calls.map(call => call[0])).toEqual([
      'https://aniwaffle.com/v1/audio/speech',
      'https://aniwaffle.com/v1/audio/speech',
      'https://jp.aniwaffle.com/v1/audio/speech',
    ]);
    for (const url of [
      baseURL,
      'https://example.org/v1',
      'https://other.aniwaffle.com/v1',
      'https://aniwaffle.com.example.org/v1',
      'https://aniwaffle.com:8443/v1',
    ]) {
      expect(() => new AniwaffleVoice({ speechModel: { baseURL: url } })).toThrow('needs its own speechModel.apiKey');
      expect(() => new AniwaffleVoice({ speechModel: { baseURL: url, apiKey: 'own-key' } })).not.toThrow();
    }
  });

  it('keeps the key out of printed, serialized and traced voices', () => {
    const voice = createVoice({ speechModel: { apiKey: 'secret-key' } });
    expect(inspect(voice, { depth: Infinity, showHidden: true })).not.toContain('secret-key');
    expect(JSON.stringify(voice)).not.toContain('secret-key');
    expect(JSON.stringify(voice.serializeForSpan())).not.toContain('secret-key');
  });

  it.each(['secret key', 'secret-key\n', 'secret-key–'])('refuses the key %j without repeating it', apiKey => {
    const error = catchError(() => createVoice({ speechModel: { apiKey } }));
    expect(error.message).toContain('API key contains a space, a line break');
    expect(inspect(error)).not.toContain('secret');
  });

  it.each(['aniwaffle.com/v1', 'https://user:pass@aniwaffle.com/v1', 'https://aniwaffle.com/v1?a=b'])(
    'refuses the address %s',
    baseURL => {
      expect(() => createVoice({ speechModel: { baseURL } })).toThrow('baseURL is not a valid address');
    },
  );

  it('refuses http:// outside this computer, models of others and impossible times', () => {
    expect(() => createVoice({ speechModel: { baseURL: 'http://aniwaffle.com/v1' } })).toThrow('must start with https://');
    expect(() => createVoice({ speechModel: { name: 'tts-1' as 'waffle:' } })).toThrow('"tts-1" is not an Aniwaffle model');
    for (const milliseconds of [0, -1, NaN, Infinity]) {
      expect(() => createVoice({ timeouts: { firstAudio: milliseconds } })).toThrow('A timeout must be');
      expect(() => createVoice({ timeouts: { idle: milliseconds } })).toThrow('A timeout must be');
    }
  });
});

describe('speak', () => {
  it('returns MP3 from Flash and Kohana by default', async () => {
    expect(await read(await createVoice().speak('<happy>Hi</happy>'))).toBe('audio');
    expect(requests).toEqual([
      {
        method: 'POST',
        path: '/v1/audio/speech',
        authorization: 'Bearer test-key',
        body: {
          model: 'waffle:0.1-flash-preview',
          voice: 'builtin_voice_068',
          input: '<happy>Hi</happy>',
          response_format: 'mp3',
        },
      },
    ]);
  });

  it('takes the model, voice and format of the call', async () => {
    const voice = createVoice({ speaker: 'Poppy', speechModel: { name: 'waffle:0.1-preview' } });
    await read(await voice.speak('Hi', { outputFormat: 'pcm_48000' }));
    await read(await voice.speak('Hi', { outputFormat: 'wav', speaker: 'my-voice-id', model: 'waffle:0.1-stereo-preview' }));
    expect(requests.map(({ path, body }) => ({ path, ...body }))).toEqual([
      {
        path: '/v1/tts',
        model: 'waffle:0.1-preview',
        voice_id: 'builtin_voice_053',
        text: 'Hi',
        output_format: 'pcm_48000',
      },
      {
        path: '/v1/audio/speech',
        model: 'waffle:0.1-stereo-preview',
        voice: 'my-voice-id',
        input: 'Hi',
        response_format: 'wav',
      },
    ]);
  });

  it('reads a text stream, also when a chunk ends inside a character', async () => {
    const bytes = Buffer.from('こん');
    await read(await createVoice().speak(Readable.from([bytes.subarray(0, 2), bytes.subarray(2), 'にちは', '\ud83d', '\udc08 Bye'])));
    expect(requests[0]!.body.input).toBe('こんにちは🐈 Bye');
  });

  it('stops reading a text that is too long', async () => {
    let chunks = 0;
    async function* endless() {
      for (;; chunks++) yield 'x'.repeat(1000);
    }
    await expect(createVoice().speak(Readable.from(endless(), { highWaterMark: 1 }))).rejects.toThrow('longer than 20,000');
    expect(chunks).toBeLessThan(30);
    await expect(createVoice().speak('x'.repeat(20_001))).rejects.toThrow('longer than 20,000');
    expect(requests).toEqual([]);
    // The last byte is the start of a character that never comes, which counts as one.
    const cut = Buffer.concat([Buffer.alloc(20_000, 'x'), Buffer.from([0xe3])]);
    await expect(createVoice().speak(Readable.from([cut]))).rejects.toThrow('longer than 20,000');
    expect(requests).toEqual([]);
    await read(await createVoice().speak('x'.repeat(20_000)));
  });

  it('speaks an answer without its thinking, link targets and unknown tags', async () => {
    await read(await createVoice().speak('<think>plan</think><happy>Read [this](https://example.org) [now]</happy>'));
    expect(requests[0]!.body.input).toBe('<happy>Read this \\[now]</happy>');
  });

  it('refuses empty text and unknown formats without a request', async () => {
    await expect(createVoice().speak(' \n')).rejects.toThrow('Input text is empty');
    await expect(createVoice().speak('<think>plan')).rejects.toThrow('Input text is empty');
    await expect(createVoice().speak('Hi', { model: 'tts-1' as 'waffle:' })).rejects.toThrow('"tts-1" is not an Aniwaffle model');
    await expect(createVoice().speak('Hi', { outputFormat: 'flac' as 'wav' })).rejects.toThrow('no output format "flac"');
    await expect(createVoice().speak('Hi', { stream: true, outputFormat: 'mp3' as 'pcm_24000' })).rejects.toThrow(
      'cannot stream mp3',
    );
    expect(requests).toEqual([]);
  });

  it('works as the output of a CompositeVoice', async () => {
    const voice = new CompositeVoice({ output: createVoice() });
    expect(await read((await voice.speak('Hi', { speaker: 'Maki' }))!)).toBe('audio');
    expect(requests[0]!.body.voice).toBe('builtin_voice_051');
  });

  it('refuses an answer that is not audio', async () => {
    answer = (_, response) => json(response, 200, { secret: 'page' });
    await expect(createVoice().speak('Hi')).rejects.toThrow('Aniwaffle answered without audio (application/json).');
    answer = (_, response) => void response.end('?');
    await expect(createVoice().speak('Hi')).rejects.toThrow('Aniwaffle answered without audio (no content type).');
    answer = (_, response) => void speech(response).end();
    await expect(createVoice().speak('Hi')).rejects.toThrow('finished without sending any audio');
  });

  it('does not wait forever for the first audio or the next', async () => {
    const voice = createVoice({ timeouts: { firstAudio: 100, idle: 50 } });
    let gone!: Promise<unknown>;
    answer = (_, response) => void (gone = closed(response));
    await expect(voice.speak('Hi')).rejects.toMatchObject({ message: 'Aniwaffle sent no audio for 0.1 seconds.', retryable: true });
    await gone;
    answer = (_, response) => {
      gone = closed(response);
      speech(response).write('one');
    };
    await expect(read(await voice.speak('Hi'))).rejects.toThrow('Aniwaffle sent no more audio for 0.05 seconds.');
    await gone;
  });

  it('gives a slow reader all the time it needs', async () => {
    answer = (_, response) => void speech(response).end('x'.repeat(1_000_000));
    const audio = await createVoice({ timeouts: { idle: 50 } }).speak('Hi');
    await delay(150);
    let size = 0;
    for await (const chunk of audio) {
      if (!size) await delay(150);
      size += chunk.length;
    }
    expect(size).toBe(1_000_000);
  });

  it('reports audio that is cut off', async () => {
    answer = (_, response) => {
      speech(response).write('one');
      setTimeout(() => response.destroy(), 20);
    };
    await expect(read(await createVoice().speak('Hi'))).rejects.toThrow('Lost the connection to Aniwaffle');
  });

  it.each(['Readable.from', 'PassThrough', 'no destroy'])('can be aborted while the text is paused: %s', async kind => {
    let resume!: () => void;
    async function* paused() {
      yield 'Hi';
      await new Promise<void>(resolve => (resume = resolve));
      yield 'again';
    }
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const text = kind === 'PassThrough' ? new PassThrough() : kind === 'no destroy' ? (paused() as unknown as Readable) : Readable.from(paused());
    if (text instanceof PassThrough) text.write('Hi');
    const abort = new AbortController();
    const remove = vi.spyOn(abort.signal, 'removeEventListener');
    const speaking = createVoice().speak(text, { abortSignal: abort.signal });
    await delay(20);
    const reason = new Error('stop');
    abort.abort(reason);
    expect(await Promise.race([speaking.catch(error => error), delay(200, 'still waiting')])).toBe(reason);
    if (kind !== 'no destroy') expect(text.destroyed).toBe(true);
    expect(remove).toHaveBeenCalled();
    // The text goes on after all. Nobody waits for it any more, and nothing is ordered.
    resume?.();
    await delay(20);
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });

  it('leaves the text alone once it has been read', async () => {
    const abort = new AbortController();
    const destroy = vi.fn();
    const text = { destroy, async *[Symbol.asyncIterator]() { yield 'Hi'; } } as unknown as Readable;
    await createVoice().speak(text, { abortSignal: abort.signal });
    abort.abort();
    expect(destroy).not.toHaveBeenCalled();
  });

  it('ends with the exact reason, also with null', async () => {
    const abort = new AbortController();
    const speaking = createVoice().speak(new PassThrough(), { abortSignal: abort.signal });
    abort.abort(null);
    await expect(speaking.catch(error => ({ error }))).resolves.toEqual({ error: null });
  });

  it('stops when the caller aborts or destroys the audio', async () => {
    let gone!: Promise<unknown>;
    let abort = new AbortController();
    const speak = (input: string | Readable = 'Hi') => createVoice().speak(input, { abortSignal: abort.signal });

    // While it reads the text.
    const text = new PassThrough();
    text.write('Hi');
    setTimeout(() => abort.abort(new Error('stop')), 20);
    await expect(speak(text)).rejects.toThrow('stop');
    expect(text.destroyed).toBe(true);
    // Before it starts.
    await expect(speak()).rejects.toThrow('stop');
    expect(requests).toEqual([]);

    // Before the first audio.
    abort = new AbortController();
    answer = (_, response) => {
      gone = closed(response);
      abort.abort(new Error('stop'));
    };
    await expect(speak()).rejects.toThrow('stop');
    await gone;

    // During the audio, even when nobody reads.
    abort = new AbortController();
    answer = (_, response) => {
      gone = closed(response);
      speech(response).write('one');
    };
    const audio = await speak();
    abort.abort(new Error('stop'));
    await gone;
    await expect(read(audio)).rejects.toThrow('stop');

    abort = new AbortController();
    (await speak()).destroy();
    await gone;
  });
});

describe('speak with stream: true', () => {
  it('returns audio before the speech is finished', async () => {
    let finish!: () => void;
    let events!: unknown[];
    onStream = (socket, received) => {
      events = received;
      send(socket, audio('one '));
      finish = () => {
        send(socket, { event: 'something-new' });
        send(socket, audio('two'));
        send(socket, { event: 'usage' });
        send(socket, { event: 'finish' });
      };
    };
    const stream = await createVoice().speak('Hi', { stream: true });
    finish();
    expect(await read(stream)).toBe('one two');
    expect(events).toEqual([
      {
        event: 'start',
        request: { model: 'waffle:0.1-flash-preview', voice_id: 'builtin_voice_068', output_format: 'pcm_24000' },
      },
      { event: 'text', text: 'Hi' },
      { event: 'stop' },
    ]);
    // The key stays out of the URL.
    expect(requests.at(-1)!.path).toBe('/v1/tts/stream?token=one%2Btime');
  });

  it('rejects when the request is refused', async () => {
    onStream = socket =>
      send(socket, { event: 'error', code: 'invalid_voice', detail: 'No such voice.', request_id: 'rq_1', retryable: false });
    await expect(createVoice().speak('Hi', { stream: true })).rejects.toMatchObject({
      message: 'No such voice. (invalid_voice, request rq_1)',
      code: 'invalid_voice',
      requestId: 'rq_1',
      retryable: false,
    });
  });

  it('keeps the advice to try again when a stream is refused, but not once there is audio', async () => {
    const refusal = { event: 'error', code: 'rate_limited', detail: 'Busy.', retryable: true };
    onStream = socket => send(socket, refusal);
    await expect(createVoice().speak('Hi', { stream: true })).rejects.toMatchObject({ message: 'Busy. (rate_limited)', retryable: true });
    for (const code of ['rate_limited', 'invalid_voice']) {
      onStream = socket => {
        send(socket, audio('one'));
        send(socket, { ...refusal, code });
      };
      const stream = await createVoice().speak('Hi', { stream: true });
      await expect(read(stream)).rejects.toMatchObject({ message: `Busy. (${code})${charged}`, retryable: false });
    }
  });

  it('warns about the charge at any other error, also without audio', async () => {
    onStream = socket => send(socket, { event: 'error', code: 'provider_unavailable', detail: 'Down.', retryable: true });
    await expect(createVoice().speak('Hi', { stream: true })).rejects.toMatchObject({
      message: `Down. (provider_unavailable)${charged}`,
      retryable: false,
    });
  });

  it('breaks the audio when the speech fails halfway', async () => {
    onStream = socket => {
      send(socket, audio('one'));
      send(socket, { event: 'error', code: 'provider_error', detail: 'Try again.', retryable: true });
    };
    const stream = await createVoice().speak('Hi', { stream: true });
    await expect(read(stream)).rejects.toMatchObject({
      message: `Try again. (provider_error)${charged}`,
      code: 'provider_error',
      retryable: false,
    });
  });

  it('reports a lost connection', async () => {
    onStream = socket => socket.terminate();
    await expect(createVoice().speak('Hi', { stream: true })).rejects.toMatchObject({
      message: `Lost the connection to Aniwaffle before the speech finished.${charged}`,
      retryable: false,
    });
  });

  it.each([
    ['text that is not JSON', '{'],
    ['null', 'null'],
    ['audio without data', '{"event":"audio"}'],
    ['bytes', Buffer.from([1, 2])],
  ])('fails cleanly at %s', async (_, message) => {
    onStream = socket => socket.send(message);
    await expect(createVoice().speak('Hi', { stream: true })).rejects.toThrow(/^Aniwaffle sent an answer that cannot be read\. The audio/);
    onStream = socket => {
      send(socket, audio('one'));
      socket.send(message);
    };
    await expect(read(await createVoice().speak('Hi', { stream: true }))).rejects.toThrow('cannot be read');
  });

  it('refuses a stream without audio, and a missing token', async () => {
    onStream = socket => {
      send(socket, { event: 'audio', audio: '' });
      send(socket, { event: 'finish' });
    };
    await expect(createVoice().speak('Hi', { stream: true })).rejects.toThrow('finished without sending any audio');
    answer = (_, response) => json(response, 201, {});
    const voice = createVoice({ speechModel: { apiKey: 'other-key' } });
    await expect(voice.speak('Hi', { stream: true })).rejects.toThrow('cannot be read');
  });

  it('fails at a socket error, also without a close event', async () => {
    const close = vi.fn();
    const socket = function (this: { onerror(): void; close(): void }) {
      this.close = close;
      setTimeout(() => this.onerror());
    };
    vi.stubGlobal('WebSocket', socket);
    // Nothing was ordered yet, so a new attempt is safe.
    await expect(createVoice().speak('Hi', { stream: true })).rejects.toMatchObject({
      message: 'Lost the connection to Aniwaffle before the speech finished.',
      retryable: true,
    });
    expect(close).toHaveBeenCalledOnce();
  });

  it('closes the connection at the end, and keeps the audio for a late reader', async () => {
    let gone!: Promise<unknown>;
    onStream = socket => {
      gone = once(socket, 'close');
      send(socket, audio('one '));
      send(socket, audio('two'));
      send(socket, { event: 'finish' });
    };
    const streams = await Promise.all([1, 2].map(() => createVoice().speak('Hi', { stream: true })));
    await gone;
    expect(await Promise.all(streams.map(read))).toEqual(['one two', 'one two']);

    const abort = new AbortController();
    const unread = await createVoice().speak('Hi', { stream: true, abortSignal: abort.signal });
    await gone;
    abort.abort(new Error('stop'));
    await expect(read(unread)).rejects.toThrow('stop');
  });

  it('closes the connection when the audio is no longer wanted', async () => {
    let gone!: Promise<unknown>;
    onStream = socket => {
      gone = once(socket, 'close');
      send(socket, audio('one'));
    };
    (await createVoice().speak('Hi', { stream: true })).destroy();
    await gone;
    for await (const _ of await createVoice().speak('Hi', { stream: true })) break;
    await gone;
    const abort = new AbortController();
    const stream = await createVoice().speak('Hi', { stream: true, abortSignal: abort.signal });
    abort.abort(new Error('stop'));
    await gone;
    await expect(read(stream)).rejects.toThrow('stop');
  });

  it('can be aborted before the first audio', async () => {
    let gone!: Promise<unknown>;
    const abort = new AbortController();
    onStream = socket => {
      gone = once(socket, 'close');
      abort.abort(new Error('stop'));
    };
    await expect(createVoice().speak('Hi', { stream: true, abortSignal: abort.signal })).rejects.toThrow('stop');
    await gone;
  });

  it('does not wait forever for a token, a connection, the first audio or the next', async () => {
    const speak = (apiKey?: string) =>
      createVoice({ timeouts: { firstAudio: 200, idle: 50 }, speechModel: { ...(apiKey && { apiKey }) } }).speak('Hi', { stream: true });
    const noAudio = { message: 'Aniwaffle sent no audio for 0.2 seconds.', retryable: true };
    answer = () => {};
    await expect(speak('other-key')).rejects.toMatchObject(noAudio);
    acceptSockets = false;
    await expect(speak()).rejects.toMatchObject(noAudio);
    acceptSockets = true;

    let gone!: Promise<unknown>;
    onStream = socket => {
      gone = once(socket, 'close');
      // Other events do not extend the wait.
      const timer = setInterval(() => send(socket, { event: 'something-new' }), 20);
      socket.on('close', () => clearInterval(timer));
    };
    await expect(speak()).rejects.toMatchObject({ message: noAudio.message + charged, retryable: false });
    await gone;
    onStream = socket => {
      gone = once(socket, 'close');
      send(socket, audio('one'));
    };
    await expect(read(await speak())).rejects.toMatchObject({
      message: `Aniwaffle sent no more audio for 0.05 seconds.${charged}`,
      retryable: false,
    });
    await gone;
  });

  it('does not collect audio without end for a reader that never comes', async () => {
    let gone!: Promise<unknown>;
    onStream = socket => {
      gone = once(socket, 'close');
      const event = JSON.stringify({ event: 'audio', audio: Buffer.alloc(8 * 1024 * 1024).toString('base64') });
      for (let i = 0; i < 9; i++) socket.send(event);
    };
    const stream = await createVoice().speak('Hi', { stream: true });
    await gone;
    await expect(read(stream)).rejects.toThrow('read too slowly');
  });

  it('shows why a key is refused', async () => {
    answer = (_, response) => json(response, 401, { code: 'unauthorized', detail: 'Invalid API key or token.' });
    const voice = createVoice({ speechModel: { apiKey: 'wrong' } });
    await expect(voice.speak('Hi', { stream: true })).rejects.toMatchObject({ status: 401 });
  });
});

describe('errors', () => {
  it('shows the detail and keeps the status for Mastra', async () => {
    answer = (_, response) =>
      json(response, 402, { code: 'insufficient_credit', detail: 'Free accepts 500 characters.', request_id: 'rq_2' });
    const error = await createVoice().speak('Hi').catch(error => error);
    expect(error).toBeInstanceOf(AniwaffleError);
    expect(error).toMatchObject({
      message: 'Free accepts 500 characters. (insufficient_credit, request rq_2)',
      status: 402,
    });
  });

  it('does not repeat a page that is not from the API, or an endless detail', async () => {
    answer = (_, response) => void response.writeHead(502).end('<html>secret proxy page</html>');
    await expect(createVoice().speak('Hi')).rejects.toThrow(/^Aniwaffle returned HTTP 502\.$/);
    answer = (_, response) => json(response, 400, { detail: 'x'.repeat(5000) });
    await expect(createVoice().speak('Hi')).rejects.toThrow(/^x{500}$/);
    answer = (_, response) => json(response, 400, { detail: 'x'.repeat(70_000) });
    await expect(createVoice().speak('Hi')).rejects.toThrow(/^Aniwaffle returned HTTP 400\.$/);
  });

  it.each([false, true])('cleans what the server says (stream: %s)', async stream => {
    const body = { code: 'bad\ntest-key', detail: 'Key test-key\r\n\u001b[31m\u202eis bad.', request_id: 5 };
    answer = (_, response) => json(response, 400, body);
    onStream = socket => send(socket, { event: 'error', ...body });
    const error = await createVoice().speak('Hi', { stream } as AniwaffleSpeakOptions).catch(error => error);
    expect(error.message).toBe(`Key [key] [31m is bad. (bad [key])${stream ? charged : ''}`);
    expect(inspect(error)).not.toContain('test-key');
  });

  it('does not follow a redirect', async () => {
    answer = (_, response) => void response.writeHead(307, { location: '/v1/elsewhere' }).end();
    await expect(createVoice().speak('Hi')).rejects.toThrow('sent a redirect, which is not followed');
    expect(requests).toHaveLength(1);
  });

  it('says when Aniwaffle cannot be reached', async () => {
    const voice = createVoice({ speechModel: { baseURL: 'http://127.0.0.1:1/v1' } });
    const error = await voice.speak('Hi').catch(error => error);
    expect(error).toMatchObject({ message: expect.stringMatching(/^Could not reach Aniwaffle at 127\.0\.0\.1:1( \([A-Z_]+\))?\.$/), retryable: true });
    expect(inspect(error)).not.toContain('test-key');
  });
});

describe('getSpeakers', () => {
  it('lists the voices that the Waffle models can use', async () => {
    const formats = ['pcm_24000', 'pcm_44100', 'pcm_48000', 'aac_44100_128'];
    answer = (_, response) =>
      json(response, 200, {
        voices: [
          { id: 'other', name: 'Other provider', output_formats: ['pcm_16000'] },
          { id: 'other-24', name: 'Other provider, 24 kHz', output_formats: ['mp3_44100_128', 'pcm_24000'] },
          { id: 'other-48', name: 'Other provider, 48 kHz', output_formats: ['opus_48000_64', 'pcm_48000'] },
          { id: 'no-name', output_formats: formats },
          null,
          { id: 'builtin_voice_068', name: 'Kohana', output_formats: formats, commercial_use: 'allowed' },
          { id: 'mine', name: 'My voice', output_formats: formats, commercial_use: 'unspecified' },
          { id: 'old', name: 'From an API without formats' },
        ],
      });
    expect(await createVoice().getSpeakers()).toEqual([
      { voiceId: 'builtin_voice_068', name: 'Kohana', language: 'ja', commercialUse: 'allowed' },
      { voiceId: 'mine', name: 'My voice', language: undefined, commercialUse: 'unspecified' },
      { voiceId: 'old', name: 'From an API without formats', language: undefined, commercialUse: undefined },
    ]);
  });

  it.each<[string, typeof answer]>([
    ['Invalid API key or token.', (_, response) => json(response, 401, { code: 'unauthorized', detail: 'Invalid API key or token.' })],
    ['cannot be read', (_, response) => json(response, 200, { voices: 'none' })],
    ['cannot be read', (_, response) => json(response, 200, { voices: [], padding: 'x'.repeat(4 * 1024 * 1024) })],
    ['Aniwaffle did not answer for 0.1 seconds.', () => {}],
  ])('lists the built-in voices and logs the reason: %s', async (reason, reply) => {
    answer = reply;
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await createVoice({ timeouts: { idle: 100 } }).getSpeakers()).toEqual(BUILT_IN_VOICES);
    expect(log.mock.calls.flat().join()).toContain(reason);
    log.mockRestore();
  });
});

it('names the package on every call to Aniwaffle, and only there', async () => {
  const client = `mastra/${JSON.parse(readFileSync('package.json', 'utf8')).version}`;
  const fetch = vi.fn(async (...[url]: Parameters<typeof globalThis.fetch>) =>
    /speech$|tts$/.test(String(url))
      ? new Response('audio', { headers: { 'content-type': 'audio/mpeg' } })
      : Response.json({ token: 'token', voices: [] }),
  );
  const socket = vi.fn(function (this: { onclose(): void; close(): void }, ..._: unknown[]) {
    this.close = () => {};
    setTimeout(() => this.onclose());
  });
  vi.stubGlobal('fetch', fetch);
  vi.stubGlobal('WebSocket', socket);
  const callAll = async (url?: string) => {
    fetch.mockClear();
    socket.mockClear();
    const voice = createVoice({ speechModel: { baseURL: url } });
    await voice.speak('Hi');
    await voice.speak('Hi', { outputFormat: 'pcm_24000' });
    await voice.getSpeakers();
    await expect(voice.speak('Hi', { stream: true })).rejects.toThrow('Lost the connection');
    const headers = [...fetch.mock.calls.map(call => call[1]!.headers), (socket.mock.calls[0]![1] as RequestInit).headers];
    return headers.map(value => new Headers(value).get('x-aniwaffle-client'));
  };
  expect(client).toMatch(/^mastra\/[0-9A-Za-z][0-9A-Za-z.+-]{0,39}$/);
  expect(await callAll()).toEqual(Array(5).fill(client));
  expect(await callAll('https://jp.aniwaffle.com/v1')).toEqual(Array(5).fill(client));
  expect(await callAll('https://notaniwaffle.com/v1')).toEqual(Array(5).fill(null));
});

it('cannot listen', async () => {
  const voice = createVoice();
  expect(await voice.getListener()).toEqual({ enabled: false });
  await expect(voice.listen()).rejects.toThrow('Aniwaffle does not support speech recognition');
});
