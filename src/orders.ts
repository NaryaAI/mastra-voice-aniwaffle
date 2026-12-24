import { createHash, randomUUID } from 'node:crypto';

/** Aniwaffle keeps a recording for 24 hours. */
const LIFETIME = 23 * 60 * 60 * 1000;
const MAX_ORDERS = 1000;

/**
 * Remembers one `Idempotency-Key` per exact request, so that Aniwaffle charges
 * the same line once, also after a lost answer. Keeps a hash, not the text.
 */
export class Orders {
  readonly #orders = new Map<string, { key: string; time: number }>();

  getKey(path: string, body: unknown): string {
    const id = createHash('sha256').update(path + JSON.stringify(body)).digest('hex');
    const known = this.#orders.get(id);
    if (known && Date.now() - known.time < LIFETIME) return known.key;
    this.#orders.delete(id);
    if (this.#orders.size >= MAX_ORDERS) this.#orders.delete(this.#orders.keys().next().value!);
    const order = { key: randomUUID(), time: Date.now() };
    this.#orders.set(id, order);
    return order.key;
  }

  /** By key, because the same request may have a newer one by now. */
  forget(key: string): void {
    for (const [id, order] of this.#orders) if (order.key === key) this.#orders.delete(id);
  }
}
