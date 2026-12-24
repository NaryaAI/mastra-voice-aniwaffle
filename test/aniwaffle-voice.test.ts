import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { CompositeVoice } from '@mastra/core/voice';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { AniwaffleError, AniwaffleVoice, type AniwaffleVoiceConfig } from '../src/index.js';
import { BUILT_IN_VOICES } from '../src/voices.js';

// A local copy of the API, so that the real fetch and WebSocket are used.
let baseURL: string;
let requests: { method: string; path: string; authorization?: string; body?: any }[];
let answer: (request: IncomingMessage, response: ServerResponse) => void;
let onStream: (socket: WebSocket, events: any[]) => void;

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
  answer(request, response);
});
const sockets = new WebSocketServer({ server, path: '/v1/tts/stream' });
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
const send = (socket: WebSocket, event: unknown) => socket.send(JSON.stringify(event));
const audio = (text: string) => ({ event: 'audio', audio: Buffer.from(text).toString('base64') });
const read = async (stream: NodeJS.ReadableStream) => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString();
};
const createVoice = ({ speechModel, ...config }: AniwaffleVoiceConfig = {}) =>
  new AniwaffleVoice({ ...config, speechModel: { apiKey: 'test-key', baseURL, ...speechModel } });

beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterAll(() => {
  sockets.close();
  server.close();
});
beforeEach(() => {
  requests = [];
  answer = (_, response) => void response.end('audio');
  onStream = () => {};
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

  it('reads ANIWAFFLE_API_KEY and keeps it out of traces', async () => {
    vi.stubEnv('ANIWAFFLE_API_KEY', 'env-key');
    const voice = new AniwaffleVoice({ speechModel: { baseURL } });
    await read(await voice.speak('Hi'));
    expect(requests[0]!.authorization).toBe('Bearer env-key');
    expect(JSON.stringify(voice.serializeForSpan())).not.toContain('env-key');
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

  it('reads a text stream', async () => {
    await read(await createVoice().speak(Readable.from([Buffer.from('こん'), 'にちは'])));
    expect(requests[0]!.body.input).toBe('こんにちは');
  });

  it('refuses empty text and unknown formats without a request', async () => {
    await expect(createVoice().speak(' \n')).rejects.toThrow('Input text is empty');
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
        socket.close();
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

  it('breaks the audio when the speech fails halfway', async () => {
    onStream = socket => {
      send(socket, audio('one'));
      send(socket, { event: 'error', code: 'provider_error', detail: 'Try again.', retryable: true });
    };
    const stream = await createVoice().speak('Hi', { stream: true });
    await expect(read(stream)).rejects.toMatchObject({ code: 'provider_error', retryable: true });
  });

  it('reports a lost connection', async () => {
    onStream = socket => socket.terminate();
    await expect(createVoice().speak('Hi', { stream: true })).rejects.toThrow('Lost the connection to Aniwaffle');
  });

  it('closes the connection when the audio is no longer wanted', async () => {
    let closed!: Promise<unknown>;
    onStream = socket => {
      closed = once(socket, 'close');
      send(socket, audio('one'));
    };
    const stream = await createVoice().speak('Hi', { stream: true });
    stream.destroy();
    await closed;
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
    await expect(createVoice().speak('Hi')).rejects.toThrow(/^x{1000}$/);
  });

  it('says when Aniwaffle cannot be reached', async () => {
    const voice = createVoice({ speechModel: { baseURL: 'http://127.0.0.1:1/v1' } });
    await expect(voice.speak('Hi')).rejects.toMatchObject({
      message: 'Could not reach Aniwaffle at 127.0.0.1:1.',
      retryable: true,
    });
  });
});

describe('getSpeakers', () => {
  it('lists the voices that the Waffle models can use', async () => {
    const formats = ['pcm_24000', 'pcm_44100', 'pcm_48000', 'aac_44100_128'];
    answer = (_, response) =>
      json(response, 200, {
        voices: [
          { id: 'other', name: 'Other provider', output_formats: ['pcm_16000'] },
          { id: 'builtin_voice_068', name: 'Kohana', output_formats: formats, commercial_use: 'allowed' },
          { id: 'mine', name: 'My voice', output_formats: formats, commercial_use: 'unspecified' },
        ],
      });
    expect(await createVoice().getSpeakers()).toEqual([
      { voiceId: 'builtin_voice_068', name: 'Kohana', language: 'ja', commercialUse: 'allowed' },
      { voiceId: 'mine', name: 'My voice', language: undefined, commercialUse: 'unspecified' },
    ]);
  });

  it('lists the built-in voices when the list cannot be loaded', async () => {
    answer = (_, response) => json(response, 401, { code: 'unauthorized', detail: 'Invalid API key or token.' });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await createVoice().getSpeakers()).toEqual(BUILT_IN_VOICES);
    expect(log.mock.calls.flat().join()).toContain('Invalid API key or token.');
    log.mockRestore();
  });
});

it('names the package on every call to Aniwaffle, and only there', async () => {
  const client = `mastra/${JSON.parse(readFileSync('package.json', 'utf8')).version}`;
  const fetch = vi.fn(async (..._: Parameters<typeof globalThis.fetch>) => Response.json({ token: 'token', voices: [] }, { status: 201 }));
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
