const MAX_DETAIL_LENGTH = 500;
const MAX_FIELD_LENGTH = 100;

/** A request Aniwaffle refused or could not finish. Codes: https://aniwaffle.com/docs/errors */
export class AniwaffleError extends Error {
  override readonly name = 'AniwaffleError';
  /** The HTTP status. Mastra's server answers with the same one. */
  readonly status?: number | undefined;
  readonly code?: string | undefined;
  readonly requestId?: string | undefined;
  /** Whether the same request can succeed on a new attempt. */
  readonly retryable: boolean;

  constructor(
    message: string,
    options: { status?: number; code?: string; requestId?: string; retryable?: boolean } = {},
  ) {
    super(message);
    this.status = options.status;
    this.code = options.code;
    this.requestId = options.requestId;
    this.retryable = options.retryable ?? false;
  }
}

/** The failure of a stream after its text was sent. */
export function withCharge(error: AniwaffleError): AniwaffleError {
  const note = 'The audio sent so far may have been charged. Speaking the line again is a new order.';
  return new AniwaffleError(`${error.message} ${note}`, { ...error, retryable: false });
}

/** Makes text from a server fit for a log: one line, not endless, and without the key if it is repeated there. */
export function clean(value: unknown, apiKey: string, maxLength = MAX_FIELD_LENGTH): string | undefined {
  if (typeof value !== 'string') return undefined;
  return (
    value
      .replaceAll(apiKey, '[key]')
      .replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, ' ')
      .trim()
      .slice(0, maxLength)
      // The cut must not leave half a character.
      .replace(/[\uD800-\uDBFF]$/, '') || undefined
  );
}

/** Reads an error body or a stream's `error` event. */
export function toError(value: unknown, fallback: string, apiKey: string, status?: number): AniwaffleError {
  const body = (value ?? {}) as Record<string, unknown>;
  const code = clean(body.code, apiKey);
  const requestId = clean(body.request_id, apiKey);
  const reference = [code, requestId && `request ${requestId}`].filter(Boolean).join(', ');
  const message = clean(body.detail, apiKey, MAX_DETAIL_LENGTH) ?? fallback;
  return new AniwaffleError(reference ? `${message} (${reference})` : message, {
    status,
    code,
    requestId,
    retryable: body.retryable === true,
  });
}
