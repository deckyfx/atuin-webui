/**
 * How long an exact-delete purge takes, roughly. It runs on the server, a
 * few atuin calls per command at 10–20 ms each: measured on a real history
 * (90 MB history.db, 185 MB records.db), well under a tenth of a second a
 * command. When the page drove it, uploading every batch was most of the
 * time.
 */
export function estimateDuration(distinct: number): string {
  const seconds = Math.ceil(distinct * 0.1);
  if (seconds < 60) return "under a minute";
  const minutes = Math.round(seconds / 60);
  return `roughly ${minutes} min`;
}
