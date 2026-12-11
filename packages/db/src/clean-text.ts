/**
 * Free text bound for a database column: C0 controls go (except newline and tab; the apps tidy those for display).
 * Carriage return (\r) is kept along with newline and tab; the rest of 0x00-0x1f and DEL go.
 * A NUL makes Postgres refuse the whole write ("invalid byte sequence ... 0x00"), so a status write carrying one fails.
 */
export function stripControlChars(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
}
