import { AniwaffleError, withCharge } from './error.js';

/**
 * The life of one call to Aniwaffle. A failure, an abort by the caller, a wait
 * that takes too long and audio nobody wants any more all lead to `end`. That
 * aborts `signal`, on which everything the call has opened is closed.
 */
export class Call {
  readonly #controller = new AbortController();
  readonly #abortSignal: AbortSignal | undefined;
  readonly #onAbort = () => this.end(this.#abortSignal!.reason);
  #timer: NodeJS.Timeout | undefined;
  /** Set when a stream's text has been sent. Unlike a file, it cannot be had again for free. */
  charged = false;

  constructor(abortSignal?: AbortSignal) {
    this.#abortSignal = abortSignal;
    if (abortSignal?.aborted) this.#onAbort();
    else abortSignal?.addEventListener('abort', this.#onAbort, { once: true });
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  /** Ends the call if this is not called again, or `rest`, within the time. */
  wait(milliseconds: number, problem: string): void {
    clearTimeout(this.#timer);
    if (this.signal.aborted) return;
    this.#timer = setTimeout(
      () => this.end(new AniwaffleError(`${problem} for ${milliseconds / 1000} seconds.`, { retryable: true })),
      milliseconds,
    );
  }

  rest(): void {
    clearTimeout(this.#timer);
  }

  /** Only the first reason counts. */
  end(reason?: unknown): void {
    this.rest();
    this.#abortSignal?.removeEventListener('abort', this.#onAbort);
    if (this.charged && reason instanceof AniwaffleError) reason = withCharge(reason);
    this.#controller.abort(reason);
  }
}
