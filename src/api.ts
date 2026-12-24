import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import type { Call } from './call.js';
import { AniwaffleError, clean, toError } from './error.js';
import { VERSION } from './version.js';

const DEFAULT_BASE_URL = 'https://aniwaffle.com/v1';
/** The only places that get the key from the environment. */
const ANIWAFFLE_ORIGINS = ['https://aniwaffle.com', 'https://jp.aniwaffle.com'];
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

const MAX_ANSWER_BYTES = 64 * 1024;
const MAX_VOICE_LIST_BYTES = 4 * 1024 * 1024;
/** Streamed audio waits here for a slow reader. This is 22 minutes of mono at 24 kHz. */
const MAX_WAITING_AUDIO_BYTES = 64 * 1024 * 1024;

export interface Connection {
  baseURL: string;
  apiKey: string;
}

export interface Timeouts {
  firstAudio: number;
  idle: number;
}

/** Checks the address and the key before anything is sent. The messages never repeat either of them. */
export function createConnection(baseURL = DEFAULT_BASE_URL, explicitKey?: string): Connection {
  const url = URL.parse(baseURL);
  if (!url || url.username || url.password || url.search || url.hash) {
    throw new Error('baseURL is not a valid address. Example: https://aniwaffle.com/v1');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOCAL_HOSTS.includes(url.hostname))) {
    throw new Error('baseURL must start with https://. Only an address on this computer can use http://.');
  }
  const isAniwaffle = ANIWAFFLE_ORIGINS.includes(url.origin);
  const apiKey = explicitKey ?? (isAniwaffle ? process.env.ANIWAFFLE_API_KEY : undefined);
  if (!apiKey) {
    throw new Error(
      isAniwaffle
        ? 'ANIWAFFLE_API_KEY is not set. Create a key at https://aniwaffle.com/app/keys'
        : 'A custom baseURL needs its own speechModel.apiKey. ANIWAFFLE_API_KEY is only sent to aniwaffle.com.',
    );
  }
  // fetch would quote such a key in its error.
  if (!/^[\x21-\x7e]+$/.test(apiKey)) {
    throw new Error(
      'The Aniwaffle API key contains a space, a line break or another character that no key has. Copy it again from https://aniwaffle.com/app/keys',
    );
  }
  return { baseURL: url.origin + url.pathname.replace(/\/+$/, ''), apiKey };
}

/** Tells Aniwaffle, and nobody else, which integration is calling. */
function clientHeader(baseURL: string): Record<string, string> {
  return /^(.+\.)?aniwaffle\.com$/.test(new URL(baseURL).hostname) ? { 'X-Aniwaffle-Client': `mastra/${VERSION}` } : {};
}

/** Sends a request and returns the response, or throws the reason Aniwaffle gives. */
async function request(connection: Connection, call: Call, path: string, body?: unknown, key?: string): Promise<Response> {
  const { baseURL, apiKey } = connection;
  const { host } = new URL(baseURL);
  let response: Response;
  try {
    response = await fetch(baseURL + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...clientHeader(baseURL),
        Authorization: `Bearer ${apiKey}`,
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
        ...(key && { 'Idempotency-Key': key }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
      signal: call.signal,
    });
  } catch (error) {
    call.signal.throwIfAborted();
    // Only the code, such as ENOTFOUND. The error itself can hold parts of the request.
    const code = (error as { cause?: { code?: unknown } }).cause?.code;
    const reason = typeof code === 'string' && /^[A-Z_]{1,40}$/.test(code) ? ` (${code})` : '';
    throw new AniwaffleError(`Could not reach Aniwaffle at ${host}${reason}.`, { retryable: true });
  }
  if (response.ok) return response;

  const { status } = response;
  if (status >= 300 && status < 400) {
    throw new AniwaffleError(`${host} sent a redirect, which is not followed. Check baseURL.`, { status });
  }
  const answer = await readJson(response, MAX_ANSWER_BYTES).catch(() => undefined);
  call.signal.throwIfAborted();
  const error = toError(answer, `Aniwaffle returned HTTP ${status}.`, apiKey, status);
  if (status !== 409 || error.code !== 'idempotency_in_progress') throw error;
  // The same line is being generated for an earlier call. Ask for that recording until the call's time is over.
  const seconds = /^[1-9]\d{0,3}$/.exec(response.headers.get('retry-after') ?? '')?.[0] ?? 2;
  await delay(Number(seconds) * 1000, undefined, { signal: call.signal }).catch(() => call.signal.throwIfAborted());
  return request(connection, call, path, body, key);
}

async function readJson(response: Response, maxBytes: number): Promise<unknown> {
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error('Too large');
    text += decoder.decode(chunk, { stream: true });
  }
  return JSON.parse(text + decoder.decode());
}

async function requestJson(
  connection: Connection,
  call: Call,
  maxBytes: number,
  path: string,
  body?: unknown,
): Promise<Record<string, unknown>> {
  const response = await request(connection, call, path, body);
  try {
    return Object(await readJson(response, maxBytes));
  } catch {
    call.signal.throwIfAborted();
    throw unreadable();
  }
}

const unreadable = () => new AniwaffleError('Aniwaffle sent an answer that cannot be read.');
const noAudio = () => new AniwaffleError('Aniwaffle finished without sending any audio.');
const lostConnection = () =>
  new AniwaffleError('Lost the connection to Aniwaffle before the speech finished.', { retryable: true });

export interface ListedVoice {
  id: string;
  name: string;
  commercial_use?: string;
}

/** https://aniwaffle.com/docs/voices */
export async function listVoices(connection: Connection, call: Call): Promise<ListedVoice[]> {
  const { voices } = await requestJson(connection, call, MAX_VOICE_LIST_BYTES, '/voices');
  if (!Array.isArray(voices)) throw unreadable();
  return voices.filter(
    voice =>
      typeof voice?.id === 'string' &&
      typeof voice.name === 'string' &&
      // Some workspaces also list voices of other providers, which the Waffle models cannot
      // speak with. Some of those have one of these formats, but only ours have both.
      (!Array.isArray(voice.output_formats) ||
        ['pcm_24000', 'pcm_48000'].every(format => voice.output_formats.includes(format))),
  );
}

/** The audio of a call. Destroying it ends the call, and the end of the call destroys it. */
function createAudio(call: Call, read: () => void): Readable {
  const audio = new Readable({
    read,
    destroy(error, callback) {
      call.end(error ?? undefined);
      callback(error);
    },
  });
  // A failure before the caller reads must not crash the process. Reading still reports it.
  audio.on('error', () => {});
  call.signal.addEventListener('abort', () => audio.destroy(call.signal.reason));
  return audio;
}

export async function fetchSpeech(
  connection: Connection,
  call: Call,
  timeouts: Timeouts,
  path: string,
  body: Record<string, unknown>,
  key: string,
): Promise<Readable> {
  call.wait(timeouts.firstAudio, 'Aniwaffle sent no audio');
  const response = await request(connection, call, path, body, key);
  const type = response.headers.get('content-type') ?? '';
  if (!response.body || !/^(audio\/|application\/octet-stream)/i.test(type)) {
    throw new AniwaffleError(`Aniwaffle answered without audio (${clean(type, connection.apiKey) ?? 'no content type'}).`);
  }

  const reader = response.body.getReader();
  const next = async (): Promise<Uint8Array | null> => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return null;
        if (value.byteLength) return value;
      }
    } catch {
      call.signal.throwIfAborted();
      throw lostConnection();
    }
  };
  const first = await next();
  if (!first) throw noAudio();
  call.rest();

  const audio = createAudio(call, () => {
    // Only the wait for Aniwaffle is limited, not the time the caller takes to read.
    call.wait(timeouts.idle, 'Aniwaffle sent no more audio');
    next().then(
      chunk => {
        call.rest();
        audio.push(chunk);
      },
      error => call.end(error),
    );
  });
  audio.push(first);
  return audio;
}

/**
 * Speaks over https://aniwaffle.com/docs/api-tts-stream. Resolves with the
 * first audio, so that a refused request rejects instead of breaking the stream.
 */
export async function streamSpeech(
  connection: Connection,
  call: Call,
  timeouts: Timeouts,
  start: Record<string, unknown>,
  text: string,
): Promise<Readable> {
  call.wait(timeouts.firstAudio, 'Aniwaffle sent no audio');
  // A refused key is reported with its reason here, but not by a failed WebSocket handshake.
  const { token } = await requestJson(connection, call, MAX_ANSWER_BYTES, '/tts/stream-tokens', {});
  if (typeof token !== 'string' || !token) throw unreadable();
  call.signal.throwIfAborted();

  const url = new URL(`${connection.baseURL}/tts/stream`);
  url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
  url.searchParams.set('token', token);

  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers: clientHeader(connection.baseURL) });
    const audio = createAudio(call, () => {});
    let started = false;
    let finished = false;

    // Closing the socket also stops the generation.
    call.signal.addEventListener('abort', () => {
      socket.close();
      reject(call.signal.reason);
    });
    /** Nothing thrown in a socket's callback may leave it: that would stop the whole process. */
    const guard = (action: () => void) => {
      if (finished || call.signal.aborted) return;
      try {
        action();
      } catch (error) {
        call.end(error instanceof AniwaffleError ? error : unreadable());
      }
    };
    const receive = (event: Record<string, unknown>) => {
      if (event.event === 'audio') {
        if (typeof event.audio !== 'string') throw unreadable();
        const chunk = Buffer.from(event.audio, 'base64');
        if (!chunk.length) return;
        if (audio.readableLength + chunk.length > MAX_WAITING_AUDIO_BYTES) {
          throw new AniwaffleError('The audio is read too slowly: more than 64 MB are waiting.');
        }
        call.wait(timeouts.idle, 'Aniwaffle sent no more audio');
        started = true;
        audio.push(chunk);
        resolve(audio);
      } else if (event.event === 'finish') {
        if (!started) throw noAudio();
        finished = true;
        call.rest();
        // What has arrived can still be read, or stopped.
        audio.push(null);
        socket.close();
      } else if (event.event === 'error') {
        // These two are refused before anything is generated. Others can be charged even without audio.
        if (!started && (event.code === 'invalid_voice' || event.code === 'rate_limited')) call.charged = false;
        throw toError(event, 'Aniwaffle could not finish the speech.', connection.apiKey);
      }
      // Later versions of the API may send other events.
    };

    socket.onopen = () =>
      guard(() => {
        socket.send(JSON.stringify({ event: 'start', request: start }));
        call.charged = true;
        socket.send(JSON.stringify({ event: 'text', text }));
        socket.send(JSON.stringify({ event: 'stop' }));
      });
    socket.onmessage = ({ data }) =>
      guard(() => {
        const event: unknown = JSON.parse(String(data));
        if (typeof event !== 'object' || event === null) throw unreadable();
        receive(event as Record<string, unknown>);
      });
    const lose = () =>
      guard(() => {
        throw lostConnection();
      });
    socket.onerror = lose;
    // Also called when the connection could not be opened.
    socket.onclose = lose;
  });
}
