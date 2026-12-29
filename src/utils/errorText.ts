/** The reason in an error. The native side rejects with plain text, not with an `Error`. */
export function errorText(error: unknown, fallback: string): string {
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return text.trim() || fallback
}