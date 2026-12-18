/**
 * User-facing vault failures: errors whose message is written for the
 * model and safe to return as a tool result. Anything else thrown inside
 * a tool is unexpected and reported generically.
 */

/** Marker property distinguishing user-facing failures. */
const VAULT_FAILURE = Symbol("vaultFailure");

/**
 * Build a user-facing failure to throw from vault code.
 *
 * @param message - what went wrong and what the model can do about it
 * @returns the error to throw
 */
export function vaultFailure(message: string): Error {
  return Object.assign(new Error(message), { [VAULT_FAILURE]: true });
}

/**
 * Whether a thrown value is a {@link vaultFailure}.
 *
 * @param error - the thrown value
 * @returns true when its message may be shown to the model
 */
export function isVaultFailure(error: unknown): error is Error {
  return error instanceof Error && VAULT_FAILURE in error;
}

/**
 * The `code` of a Node.js system error (e.g. "ENOENT"), if any.
 *
 * @param error - the thrown value
 * @returns the code, or undefined
 */
export function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  return typeof error.code === "string" ? error.code : undefined;
}
