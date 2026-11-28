// Structured JSON lines to stdout, which the Sprite service log captures.
// Callers pass identifiers and counts only: never tokens, signed URLs or
// transcript text.
export function log(event: string, message: string, fields: Record<string, unknown> = {}): void {
  process.stdout.write(
    `${JSON.stringify({ at: new Date().toISOString(), event, message, ...fields })}\n`,
  );
}
