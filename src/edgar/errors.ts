/**
 * Typed error taxonomy (ARCHITECTURE.md "Error taxonomy" + invariant #7).
 *
 * One class per failure mode. The transport layer maps these centrally:
 *   - dev `/api` route  → RFC 9457 problem+json (this slice)
 *   - `/mcp` later      → JSON-RPC error object with our code in `data`
 * Stack traces NEVER leave the Worker: only `code`, `title`, and (where relevant)
 * `retryAfterSeconds` are serialized. The tool layer throws these; the route maps them.
 */

/** Stable machine codes — the contract clients key on, independent of HTTP status. */
export type ConduitErrorCode =
  | "QueryInvalid"
  | "EntityNotFound"
  | "FilingNotFound"
  | "SectionNotFound"
  | "UpstreamUnavailable"
  | "UpstreamRateDeferred"
  | "PayloadTooLarge"
  | "ClientBudgetExceeded";

export abstract class ConduitError extends Error {
  abstract readonly code: ConduitErrorCode;
  /** HTTP status for the problem+json mapping on the dev route. */
  abstract readonly httpStatus: number;
  /** Present only on UpstreamRateDeferred. */
  readonly retryAfterSeconds?: number;

  /** Client-safe problem+json body (no stack, no internals). */
  toProblem(): {
    type: string;
    title: string;
    status: number;
    code: ConduitErrorCode;
    detail: string;
    retryAfterSeconds?: number;
  } {
    return {
      type: `https://conduit.samlatino.dev/errors/${this.code}`,
      title: this.code,
      status: this.httpStatus,
      code: this.code,
      detail: this.message,
      ...(this.retryAfterSeconds !== undefined
        ? { retryAfterSeconds: this.retryAfterSeconds }
        : {}),
    };
  }
}

/** Bad params or an undecodable/corrupt cursor. */
export class QueryInvalid extends ConduitError {
  readonly code = "QueryInvalid" as const;
  readonly httpStatus = 422;
}

/** No EDGAR entity matched the ticker/name/CIK (submissions or ticker map returned nothing). */
export class EntityNotFound extends ConduitError {
  readonly code = "EntityNotFound" as const;
  readonly httpStatus = 404;
}

/** Accession folder or named document returned 404 upstream. */
export class FilingNotFound extends ConduitError {
  readonly code = "FilingNotFound" as const;
  readonly httpStatus = 404;
}

/** Named section absent from the scanned window (continuation via cursor is possible). */
export class SectionNotFound extends ConduitError {
  readonly code = "SectionNotFound" as const;
  readonly httpStatus = 404;
}

/** Timeout or 5xx after bounded backoff. */
export class UpstreamUnavailable extends ConduitError {
  readonly code = "UpstreamUnavailable" as const;
  readonly httpStatus = 502;
}

/**
 * Fair-access budget denied the request (invariant #1). Carries retry-after. In this
 * slice the budget is a no-op seam; the [SECURITY/Opus] DO fills it and this error is
 * what clients see when the global 10 req/s budget is exhausted.
 */
export class UpstreamRateDeferred extends ConduitError {
  readonly code = "UpstreamRateDeferred" as const;
  readonly httpStatus = 429;
  override readonly retryAfterSeconds: number;
  constructor(message: string, retryAfterSeconds: number) {
    super(message);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** Defensive result-cap breach (should never happen once max_chars is enforced). */
export class PayloadTooLarge extends ConduitError {
  readonly code = "PayloadTooLarge" as const;
  readonly httpStatus = 413;
}

/**
 * Inbound abuse control tripped ([SECURITY/Opus]; ARCHITECTURE "Inbound abuse control").
 * A single caller exceeded its sliding-window budget on the keyless surface. Carries
 * retry-after AND the IETF RateLimit-* values so the transport emits standards headers.
 */
export class ClientBudgetExceeded extends ConduitError {
  readonly code = "ClientBudgetExceeded" as const;
  readonly httpStatus = 429;
  override readonly retryAfterSeconds: number;
  /** RateLimit-Limit / -Remaining / -Reset for the response headers. */
  readonly rateLimit: { limit: number; remaining: number; resetSeconds: number };
  constructor(
    message: string,
    retryAfterSeconds: number,
    rateLimit: { limit: number; remaining: number; resetSeconds: number },
  ) {
    super(message);
    this.retryAfterSeconds = retryAfterSeconds;
    this.rateLimit = rateLimit;
  }
}
