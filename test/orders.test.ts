import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { AniwaffleVoice, type AniwaffleSpeakOptions, type AniwaffleVoiceConfig } from '../src/index.js';

/**
 * Counts orders as Aniwaffle does: a new key is a new order, and a known one
 * returns the first recording. What the next requests meet:
 * - `lost`: ordered, and no answer arrives
 * - `partial`: ordered, and the connection breaks after the first audio
 * - `slow`: ordered, and ready after 300 ms, also when the client has left
 * - `402`, `429`: refused, so the key is free again
 * - `410`: the recording of a known key is gone
 */
let next: ('lost' | 'partial' | 'slow' | 402 | 429 | 410)[];
let orders: Map<string, { body: string; ready: boolean }>;
/** Requests without a key. There must never be one. */
let unkeyed: string[];
let sent: { key: string; path: string; time: number }[];
let retryAfter: string | undefined;

const server = createServer(async (request, response) => {
  let body = '';
  for await (const chunk of request) body += chunk;
  const key = request.headers['idempotency-key'];
  // Aniwaffle would take such a request as a new order each time.
  if (typeof key !== 'string' || !key) {
    unkeyed.push(request.url!);
    return void response.writeHead(500).end();
  }
  sent.push({ key, path: request.url!, time: Date.now() });
  const refuse = (status: number, code: string, retryable = false, headers = {}) =>
    void response.writeHead(status, headers).end(JSON.stringify({ code, retryable, detail: `${code}.`, request_id: 'rq_1' }));
  const known = orders.get(key);
  if (known && known.body !== body) return refuse(409, 'idempotency_conflict');
  if (known && !known.ready) return refuse(409, 'idempotency_in_progress', true, retryAfter && { 'retry-after': retryAfter });
  const event = next.shift();
  if (event === 410) return refuse(410, 'idempotency_result_unavailable');
  if (event === 402) return refuse(402, 'insufficient_credit');
  if (event === 429) return refuse(429, 'rate_limited', true);
  const order = known ?? { body, ready: event !== 'slow' };
  orders.set(key, order);
  if (event === 'lost') return void response.destroy();
  if (event === 'slow') await delay(300);
  order.ready = true;
  response.writeHead(200, { 'content-type': 'audio/mpeg' });
  if (event !== 'partial') return void response.end(`take ${[...orders.keys()].indexOf(key) + 1}`);
  response.write('take');
  setTimeout(() => response.destroy(), 20);
});

let voice: AniwaffleVoice;
const createVoice = (timeouts?: AniwaffleVoiceConfig['timeouts']) =>
  new AniwaffleVoice({
    speechModel: { apiKey: 'test-key', baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` },
    timeouts,
  });
const speak = async (text = 'Hi', options?: AniwaffleSpeakOptions, from = voice) => {
  let audio = '';
  for await (const chunk of await from.speak(text, options)) audio += chunk;
  return audio;
};

beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
});
afterAll(() => {
  server.close();
  server.closeAllConnections();
});
beforeEach(() => {
  next = [];
  orders = new Map();
  sent = [];
  unkeyed = [];
  retryAfter = '1';
  voice = createVoice();
});
afterEach(() => {
  vi.useRealTimers();
  expect(unkeyed).toEqual([]);
});

it('orders the same line once, and each other request anew', async () => {
  expect([await speak(), await speak()]).toEqual(['take 1', 'take 1']);
  expect(sent[0]!.key).toMatch(/^[\da-f]{8}-[\da-f]{4}-4/);
  await speak('Hi', { outputFormat: 'pcm_24000' });
  await speak('Hi', { outputFormat: 'pcm_24000' });
  expect(orders.size).toBe(2);
  await speak('Hi.');
  await speak('Hi', { speaker: 'Miharu' });
  await speak('Hi', { model: 'waffle:0.1-preview' });
  await speak('Hi', { outputFormat: 'wav' });
  await speak('Hi', {}, createVoice());
  expect(orders.size).toBe(7);
});

it('orders once for two calls at the same time', async () => {
  next = ['slow'];
  expect(await Promise.all([speak(), speak()])).toEqual(['take 1', 'take 1']);
  expect(orders.size).toBe(1);
  // One of them was told to ask again after a second.
  expect(sent).toHaveLength(3);
  expect(sent[2]!.time - sent[1]!.time).toBeGreaterThanOrEqual(990);
});

it.each([undefined, '0'])('asks again after two seconds when the time is %s', async value => {
  retryAfter = value;
  next = ['slow'];
  await Promise.all([speak(), speak()]);
  expect(sent[2]!.time - sent[1]!.time).toBeGreaterThanOrEqual(1990);
  expect(orders.size).toBe(1);
});

it.each(['lost', 'partial'] as const)('orders once when the answer is %s and the caller tries again', async event => {
  next = [event];
  await expect(speak()).rejects.toMatchObject({ retryable: true });
  expect(await speak()).toBe('take 1');
  expect(orders.size).toBe(1);
});

it('orders once when a time limit ends the first call', async () => {
  voice = createVoice({ firstAudio: 100 });
  next = ['slow'];
  await expect(speak()).rejects.toMatchObject({ message: 'Aniwaffle sent no audio for 0.1 seconds.', retryable: true });
  await delay(300);
  expect(await speak()).toBe('take 1');
  expect(orders.size).toBe(1);
});

it('orders once when the caller aborts and tries again', async () => {
  next = ['slow'];
  await expect(speak('Hi', { abortSignal: AbortSignal.timeout(100) })).rejects.toThrow('timeout');
  expect(await speak()).toBe('take 1');
  expect(orders.size).toBe(1);
});

it.each([402, 429] as const)('orders once after a refusal with %s', async status => {
  next = [status];
  await expect(speak()).rejects.toMatchObject({ status, retryable: status === 429 });
  expect(orders.size).toBe(0);
  expect(await speak()).toBe('take 1');
  expect(orders.size).toBe(1);
});

it('says once that a recording is gone, then orders a new one', async () => {
  next = ['lost', 410];
  await expect(speak()).rejects.toMatchObject({ retryable: true });
  await expect(speak()).rejects.toMatchObject({
    message: 'This line may already have been charged, but its recording is gone. Speaking it again orders a new one.',
    status: 410,
    code: 'idempotency_result_unavailable',
    requestId: 'rq_1',
    retryable: false,
  });
  expect([await speak(), await speak()]).toEqual(['take 2', 'take 2']);
  expect(orders.size).toBe(2);
});

it('forgets only the order that is gone, not a newer one', async () => {
  await speak();
  const { fetch } = globalThis;
  let release!: () => void;
  // The first of two answers arrives late, when the line has been ordered anew.
  vi.stubGlobal('fetch', async (...input: Parameters<typeof fetch>) => {
    vi.unstubAllGlobals();
    const response = await fetch(...input);
    await new Promise<void>(resolve => (release = resolve));
    return response;
  });
  next = [410, 410];
  const late = speak().catch(error => error);
  await expect.poll(() => release).toBeDefined();
  await expect(speak()).rejects.toMatchObject({ status: 410 });
  await speak();
  release();
  expect(await late).toMatchObject({ status: 410 });
  await speak();
  expect(orders.size).toBe(2);
});

it("uses the caller's own key and does not remember it", async () => {
  await speak('Hi', { idempotencyKey: 'mine-1' });
  await speak('Hi', { idempotencyKey: 'mine-1' }, createVoice());
  expect([...orders.keys()]).toEqual(['mine-1']);
  await speak('Hi', { idempotencyKey: 'mine-2' });
  expect([...orders.keys()]).toEqual(['mine-1', 'mine-2']);
  expect(await speak()).toBe('take 3');
  await expect(speak('Bye', { idempotencyKey: 'mine-1' })).rejects.toMatchObject({
    message: 'idempotency_conflict. (idempotency_conflict, request rq_1)',
    status: 409,
    retryable: false,
  });
  next = [410];
  await expect(speak('Hi', { idempotencyKey: 'mine-1' })).rejects.toThrow('A new idempotencyKey orders a new one.');
  expect(orders.size).toBe(3);
});

it('refuses a key that cannot be used', async () => {
  for (const idempotencyKey of ['', 'a b', 'a\nb', 'ü', 'x'.repeat(201)]) {
    await expect(speak('Hi', { idempotencyKey })).rejects.toThrow('idempotencyKey must be a string of 1 to 200');
  }
  await expect(speak('Hi', { stream: true, idempotencyKey: 'mine' } as object)).rejects.toThrow('Omit it with stream: true');
  expect(sent).toEqual([]);
});

it.each([0, 1, false, true, null, {}, []])('refuses %j as a key, because JSON can hold it', async idempotencyKey => {
  await expect(speak('Hi', { idempotencyKey } as object)).rejects.toThrow('idempotencyKey must be a string');
  expect([sent, unkeyed]).toEqual([[], []]);
});

it('takes "0" as a key', async () => {
  await speak('Hi', { idempotencyKey: '0' });
  await speak('Hi', { idempotencyKey: '0' });
  expect([...orders.keys()]).toEqual(['0']);
});

it('waits for a running order only until the time for the first audio is over, or an abort', async () => {
  next = ['slow'];
  const first = speak();
  await expect.poll(() => orders.size).toBe(1);
  const order = [...orders.values()][0]!;
  await first;
  order.ready = false;
  const waiting = createVoice({ firstAudio: 1500 });
  const idempotencyKey = [...orders.keys()][0]!;
  await expect(speak('Hi', { idempotencyKey }, waiting)).rejects.toMatchObject({
    message: 'Aniwaffle sent no audio for 1.5 seconds.',
    retryable: true,
  });
  expect(sent).toHaveLength(3);
  const start = Date.now();
  const reason = new Error('stop');
  const abort = new AbortController();
  setTimeout(() => abort.abort(reason), 100);
  await expect(speak('Hi', { idempotencyKey, abortSignal: abort.signal }, waiting)).rejects.toBe(reason);
  expect(Date.now() - start).toBeLessThan(500);
});

it('remembers an order for 23 hours', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  await speak();
  vi.setSystemTime(Date.now() + 23 * 3600_000 - 1);
  await speak();
  expect(orders.size).toBe(1);
  vi.setSystemTime(Date.now() + 1);
  expect([await speak(), await speak()]).toEqual(['take 2', 'take 2']);
  expect(orders.size).toBe(2);
});

it('remembers 1,000 orders and drops the oldest first', async () => {
  for (let i = 0; i < 1001; i += 77) await Promise.all(Array.from({ length: 77 }, (_, j) => speak(`Line ${i + j}`)));
  expect(orders.size).toBe(1001);
  await speak('Line 1');
  await speak('Line 1000');
  expect(orders.size).toBe(1001);
  await speak('Line 0');
  expect(orders.size).toBe(1002);
});
