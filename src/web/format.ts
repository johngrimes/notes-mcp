/**
 * Formatting of dates and sizes for the pages, following Gambol's content
 * guide: "15 December 2026", "4.2 MB".
 */

const DATE_FORMAT = new Intl.DateTimeFormat("en-AU", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "Australia/Brisbane",
});

/**
 * Format a timestamp as a date in Brisbane time.
 *
 * @param iso - ISO 8601 timestamp
 * @returns e.g. "15 December 2026"
 */
export function formatDate(iso: string): string {
  return DATE_FORMAT.format(new Date(iso));
}

export { formatBytes } from "../obsidian/usage";
