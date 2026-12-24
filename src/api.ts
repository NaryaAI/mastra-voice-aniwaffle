import { Readable } from 'node:stream';
import { VERSION } from './version.js';

const MAX_DETAIL_LENGTH = 1000;

/** A request Aniwaffle refused or could not finish. Codes: https://aniwaffle.com/docs/errors */
export class AniwaffleError extends Error {
  override readonly name = 'AniwaffleError';
  /** The HTTP status. Mastra's server answers with the same one. */
  readonly status?: number;
  readonly code?: string;
  readonly requestId?: string;
  /** Whether the same request can succeed on a new attempt. */
  readonly retryable: boolean;

  constructor(
    message: string,
    options: { status?: number; code?: string; requestId?: string; retryable?: boolean; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.status = options.status;
    this.code = options.code;
    this.requestId = options.requestId;
    this.retryable = options.retryable ?? false;
  }
}

export interface Connection {
  baseURL: string;
  apiKey: string;
}

/** Tells Aniwaffle, and nobody else, which integration is calling. */
function clientHeader(baseURL: string): Record<string, string> {
  return /^(.+\.)?aniwaffle\.com$/.test(new URL(baseURL).hostname) ? { 'X-Aniwaffle-Client': `mastra/${VERSION}` } : {};
}

/** Sends a request and returns the response, or throws the reason Aniwaffle gives. */
export async function request({ baseURL, apiKey }: Connection, path: string, body?: unknown): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(baseURL + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...clientHeader(baseURL),
        Authorization: `Bearer ${apiKey}`,
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (cause) {
    throw new AniwaffleError(`Could not reach Aniwaffle at ${new URL(baseURL).host}.`, { cause, retryable: true });
  }
  if (response.ok) return response;

  const error: unknown = await response.json().catch(() => undefined);
  throw toError(error, `Aniwaffle returned HTTP ${response.status}.`, response.status);
}

/** Reads an error body or a stream's `error` event. */
function toError(value: unknown, fallback: string, status?: number): AniwaffleError {
  const { detail, code, request_id, retryable } = (value ?? {}) as Record<string, unknown>;
  const text = (field: unknown, length: number) =>
    typeof field === 'string' && field ? field.slice(0, length) : undefined;
  const fields = { status, code: text(code, 100), requestId: text(request_id, 100), retryable: retryable === true };
  const reference = [fields.code, fields.requestId && `request ${fields.requestId}`].filter(Boolean).join(', ');
  const message = text(detail, MAX_DETAIL_LENGTH) ?? fallback;
  return new AniwaffleError(reference ? `${message} (${reference})` : message, fields);
}

/**
 * Speaks over https://aniwaffle.com/docs/api-tts-stream. Resolves with the
 * first audio, so that a refused request rejects instead of breaking the stream.
 */
export async function openSpeechStream(
  connection: Connection,
  start: Record<string, unknown>,
  text: string,
): Promise<Readable> {
  // A refused key is reported with its reason here, but not by a failed WebSocket handshake.
  const response = await request(connection, '/tts/stream-tokens', {});
  const { token } = (await response.json()) as { token: string };
  const url = new URL(`${connection.baseURL}/tts/stream`);
  url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
  url.searchParams.set('token', token);

  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers: clientHeader(connection.baseURL) });
    const audio = new Readable({
      read() {},
      // Closing the socket also stops the generation.
      destroy(error, callback) {
        socket.close();
        callback(error);
      },
    });
    // A failure before the caller reads must not crash the process. Reading still reports it.
    audio.on('error', () => {});
    let started = false;
    let finished = false;
    const fail = (error: AniwaffleError) => {
      if (started) audio.destroy(error);
      else audio.destroy();
      reject(error);
    };

    socket.onopen = () => {
      socket.send(JSON.stringify({ event: 'start', request: start }));
      socket.send(JSON.stringify({ event: 'text', text }));
      socket.send(JSON.stringify({ event: 'stop' }));
    };
    socket.onmessage = ({ data }) => {
      if (audio.destroyed) return;
      const event = JSON.parse(String(data)) as { event: string; audio: string };
      if (event.event === 'audio') {
        audio.push(Buffer.from(event.audio, 'base64'));
        started = true;
        resolve(audio);
      } else if (event.event === 'finish') {
        finished = true;
        audio.push(null);
        resolve(audio);
      } else if (event.event === 'error') {
        fail(toError(event, 'Aniwaffle could not finish the speech.'));
      }
    };
    // Also called when the connection could not be opened.
    socket.onclose = () => {
      if (finished || audio.destroyed) return;
      fail(new AniwaffleError('Lost the connection to Aniwaffle before the speech finished.', { retryable: true }));
    };
  });
}
