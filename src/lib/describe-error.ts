/**
 * Turn anything thrown into a line a person can act on.
 *
 * The Supabase client does not throw Error instances. It returns, and our
 * code rethrows, a PostgrestError: a plain object of
 * { message, details, hint, code }. `String(plainObject)` is the literal
 * text "[object Object]", so a campaign wave once recorded its own failure
 * as "[object Object]" and the real cause -- a mismatched ON CONFLICT
 * target -- had to be found by hand.
 *
 * Anything that carries a message is reported by it, with the Postgres code
 * and hint appended when they are there, because the code is what makes an
 * error searchable and the hint is usually the fix.
 */
export function describeError(err: unknown): string {
  if (err instanceof Error && err.message) return err.message

  if (err && typeof err === 'object') {
    const e = err as {
      message?: unknown
      details?: unknown
      hint?: unknown
      code?: unknown
    }

    const message = typeof e.message === 'string' ? e.message.trim() : ''
    if (message) {
      const parts = [message]
      if (typeof e.details === 'string' && e.details.trim()) {
        parts.push(e.details.trim())
      }
      if (typeof e.hint === 'string' && e.hint.trim()) {
        parts.push(`Hint: ${e.hint.trim()}`)
      }
      const body = parts.join(' — ')
      return typeof e.code === 'string' && e.code
        ? `[${e.code}] ${body}`
        : body
    }

    // No message to go on. JSON at least carries the shape, where
    // String() would throw away everything.
    try {
      const json = JSON.stringify(err)
      if (json && json !== '{}') return json
    } catch {
      // Circular or otherwise unserializable; fall through.
    }
  }

  const asString = String(err)
  return asString === '[object Object]'
    ? 'An unrecognized error with no message was thrown.'
    : asString
}
