/**
 * session-token.ts — the `{session_id}` placeholder in path patterns.
 *
 * A policy is static: it cannot name "the directory belonging to the session
 * running right now". A pattern may therefore carry the literal token
 * `{session_id}`, which is replaced by the running session's id when the
 * session's ruleset is composed. Everything else about the pattern is ordinary
 * wildcard syntax, so
 *
 *     "~/.cache/tmp/pi/{session_id}/*": "allow"
 *
 * grants the current session's own temp tree and nothing beside it: a sibling
 * session's directory stays unmatched and keeps asking.
 *
 * Three properties keep this fail-closed:
 *
 * - **No id, no expansion.** An ephemeral host, or a session manager without an
 *   id, leaves the token in place; a pattern containing `{session_id}` then
 *   matches no real path, so the rule is inert and the check falls through to
 *   the catch-all rather than reaching anything.
 * - **Only an id-shaped value is substituted.** An id is spliced into a
 *   *pattern*, so an id holding `*` or `?` would widen the rule it appears in.
 *   Anything outside a conservative character set is refused the same way an
 *   absent id is.
 * - **The substitution is literal.** Characters are inserted, not escaped or
 *   interpreted, so no id can turn into wildcard syntax.
 */

import type { Ruleset } from "./rule";

/** The token as written in a pattern. */
export const SESSION_TOKEN = "{session_id}";

/**
 * What a session id may look like for substitution: the characters Pi's own ids
 * and a plain UUID use. Deliberately stricter than "anything but a wildcard",
 * because an id is spliced into a pattern.
 */
const SAFE_SESSION_ID = /^[A-Za-z0-9._-]+$/;

/**
 * Replace every `{session_id}` in `pattern` with `sessionId`.
 *
 * Returns `pattern` unchanged when it holds no token, and when `sessionId` is
 * absent or not id-shaped — leaving the token, which matches nothing real.
 */
export function expandSessionToken(
  pattern: string,
  sessionId: string | null,
): string {
  if (!pattern.includes(SESSION_TOKEN)) return pattern;
  if (sessionId === null || !SAFE_SESSION_ID.test(sessionId)) return pattern;
  return pattern.replaceAll(SESSION_TOKEN, sessionId);
}

/**
 * {@link expandSessionToken} over a whole ruleset, preserving order, surface,
 * action, reason, origin, and layer — only `pattern` can differ. Returns the
 * input array untouched when no rule carries the token, so the common path
 * allocates nothing.
 */
export function expandSessionTokens(
  rules: Ruleset,
  sessionId: string | null,
): Ruleset {
  if (!rules.some((rule) => rule.pattern.includes(SESSION_TOKEN))) return rules;
  return rules.map((rule) => {
    const pattern = expandSessionToken(rule.pattern, sessionId);
    return pattern === rule.pattern ? rule : { ...rule, pattern };
  });
}
