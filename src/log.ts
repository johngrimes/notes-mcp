/**
 * Structured audit log: one JSON line per event on stdout. Callers pass
 * identifiers, tool names, paths and outcomes only - never note content,
 * search queries, passwords, codes, tokens or secrets.
 */

/** Audit events notes-mcp records. */
export type AuditEvent =
  | "sign_in"
  | "sign_out"
  | "vault_connect"
  | "client_register"
  | "consent"
  | "token_issue"
  | "token_revoke"
  | "grant_revoke"
  | "tool_call"
  | "sync_state"
  | "account_delete";

/** A sink for audit lines (tests capture them). */
export type AuditSink = (line: string) => void;

let sink: AuditSink = (line) => console.log(line);

/**
 * Replace the audit sink (tests).
 *
 * @param next - the new sink
 * @returns the previous sink, to restore afterwards
 */
export function setAuditSink(next: AuditSink): AuditSink {
  const previous = sink;
  sink = next;
  return previous;
}

/**
 * Write one audit line.
 *
 * @param event - what happened
 * @param fields - identifiers and outcome; never secrets or content
 */
export function audit(
  event: AuditEvent,
  fields: Record<string, unknown>,
): void {
  sink(JSON.stringify({ time: new Date().toISOString(), event, ...fields }));
}
