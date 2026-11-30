/**
 * Prompt surfaces: operator-named extensions that show the ask prompt in place
 * of the inline dialog, and answer it there.
 *
 * A permission ask is rendered by exactly one site — {@link
 * requestPermissionDecision} — and that site is the only code that can return a
 * decision to the gate waiting on it. This module makes *who asks the human*
 * that site's choice: the inline dialog and the `select` fallback stay the two
 * built-in answers, and a registered surface is a third, like `authorizerChain`
 * makes *who decides* pluggable.
 *
 * The seam is authority-neutral by construction. A surface is offered exactly
 * the options the dialog would offer, by their dialog action ids, and
 * {@link readPromptSurfaceAnswer} maps an answer back through the same decision
 * builders the dialog uses. It can therefore grant nothing the dialog could not,
 * widen nothing, and answer nothing the prompt did not ask. Registration grants
 * nothing on its own: the operator activates a surface by naming it in
 * `promptSurface`, the same opt-in model as `authorizerChain` (ADR 0007 §4), and
 * a name nothing registered falls back to the dialog — more prompting, never
 * less.
 *
 * A surface that cannot ask (no display, missing binary, a crashed helper)
 * throws, and the caller falls through to the dialog. It must not resolve a
 * denial for a human who was never shown the prompt (#719).
 */

import type { PromptAction } from "#src/config/dialog-keys";
import type { DebugReviewLogger } from "#src/logging/session-logger";
import type { PromptRequestFacts } from "#src/presentation/prompt-payload";
import {
  APPROVE_FOR_SESSION_OPTION,
  APPROVE_OPTION,
  createDeniedPermissionDecision,
  DENY_OPTION,
  DENY_WITH_REASON_OPTION,
  type RequestPermissionOptions,
  sessionApproval,
  type UnattributedDecision,
} from "./permission-dialog";

/** One answer a surface may offer, named by the dialog action it stands for. */
export interface PromptSurfaceOption {
  /** Stable id: the dialog's own action name, never a label. */
  readonly id: PromptAction;
  /** The label the dialog shows for it, so a surface can render it verbatim. */
  readonly label: string;
  /** Present on `denyWithReason`: the answer may carry a teaching `reason`. */
  readonly needsReason?: true;
}

/** Which session a forwarded ask's session grant covers. */
export type PromptSurfaceScope = "subagent" | "servingSession";

/** The ask a surface is handed: the prompt as data, with nothing left to derive. */
export interface PromptSurfaceView {
  readonly version: 1;
  /** Correlates the ask with the review log and the `permissions:*` events. */
  readonly requestId?: string;
  /** The prompt title the dialog shows, including the forwarded suffix. */
  readonly title: string;
  /**
   * The prompt text as the `select` fallback renders it, so a surface that shows
   * plain wrapped text needs no renderer of its own. A surface that wants a rich
   * layout re-renders from {@link request} instead.
   */
  readonly message: string;
  /** The structured request the message describes (ADR 0011 §2). */
  readonly request: PromptRequestFacts;
  /** The subagent that raised a forwarded ask; `null` for this session's own. */
  readonly agentName: string | null;
  /** The answers offered, in the order the dialog offers them. */
  readonly options: readonly PromptSurfaceOption[];
  /**
   * Present when a session grant can be scoped: which session it covers. An
   * answer without `scope` takes `default`.
   */
  readonly scopeChoice?: {
    readonly default: "subagent";
    readonly labels: Readonly<Record<PromptSurfaceScope, string>>;
  };
}

/** What a surface answered. */
export interface PromptSurfaceAnswer {
  /** One of the offered option ids. */
  readonly optionId: string;
  /** For a session option on an ask that offers a scope choice. */
  readonly scope?: PromptSurfaceScope;
  /** For `denyWithReason`, the reason to show the agent. */
  readonly reason?: string;
}

/**
 * A surface that asks instead of the inline dialog.
 *
 * `present` runs while the answer window is open and must resolve the human's
 * answer, or `undefined` to withdraw without asking. Throw when the surface
 * cannot ask at all: the caller then falls through to the dialog rather than
 * denying.
 *
 * `signal` aborts when the prompt closes for any reason — the answer window
 * expiring, or the session ending — and the surface then dismisses whatever it
 * showed. A surface never owns timeout policy: it may shorten the wait, never
 * extend it.
 */
export interface PromptSurface {
  present(
    view: PromptSurfaceView,
    signal: AbortSignal,
  ): Promise<PromptSurfaceAnswer | undefined>;
}

/** Read side of the registry (ISP). */
export interface PromptSurfaceLookup {
  get(name: string): PromptSurface | undefined;
}

/** Write side of the registry (ISP). */
export interface PromptSurfaceRegistrar {
  register(name: string, surface: PromptSurface): () => void;
}

/**
 * Factory-owned storage for registered surfaces: one per name, a duplicate
 * throws, and the disposer is identity-guarded so a stale call cannot evict a
 * later registration — the `AuthorizerRegistry` shape.
 */
export class PromptSurfaceRegistry
  implements PromptSurfaceLookup, PromptSurfaceRegistrar
{
  private readonly surfaces = new Map<string, PromptSurface>();

  register(name: string, surface: PromptSurface): () => void {
    if (this.surfaces.has(name)) {
      throw new Error(`A prompt surface is already registered for '${name}'.`);
    }
    this.surfaces.set(name, surface);
    return () => {
      if (this.surfaces.get(name) === surface) {
        this.surfaces.delete(name);
      }
    };
  }

  get(name: string): PromptSurface | undefined {
    return this.surfaces.get(name);
  }
}

/** A configured surface, resolved for one prompt. */
export interface NamedPromptSurface {
  readonly name: string;
  readonly surface: PromptSurface;
}

/**
 * The surface the operator configured, or `undefined` for the built-in dialog.
 *
 * An empty or unregistered name resolves to `undefined` on purpose: a typo means
 * the dialog asks, never a silent deny, and a node that never registered the
 * extension behaves exactly as it did before this seam existed.
 */
export function resolvePromptSurface(
  name: string | undefined,
  lookup: PromptSurfaceLookup,
): NamedPromptSurface | undefined {
  if (!name) return undefined;
  const surface = lookup.get(name);
  return surface ? { name, surface } : undefined;
}

/**
 * The prompt preferences for the operator's configured surface.
 *
 * Returns `{}` — the built-in dialog — when nothing is configured, and for a
 * name nothing registered, after reporting it once: a typo should be visible and
 * then stay quiet, rather than writing a line to the review log on every prompt.
 * Spread the result into `PromptPreferences` so the prompt site reads one field.
 */
export function configuredPromptSurface(
  name: string | undefined,
  lookup: PromptSurfaceLookup,
  reported: Set<string>,
  logger: Pick<DebugReviewLogger, "review">,
): { promptSurface?: NamedPromptSurface } {
  if (!name) return {};
  const resolved = resolvePromptSurface(name, lookup);
  if (resolved) return { promptSurface: resolved };
  if (!reported.has(name)) {
    reported.add(name);
    logger.review("prompt_surface_vacant", { name });
  }
  return {};
}

/** What a surface prompt is built from. */
export interface PromptSurfaceViewInput {
  requestId?: string;
  title: string;
  message: string;
  request: PromptRequestFacts;
  agentName: string | null;
  options?: RequestPermissionOptions;
}

/**
 * Build the ask a surface is handed, offering exactly the dialog's options.
 *
 * The labels come from the dialog's own constants and the per-ask overrides, so
 * a surface that renders them verbatim cannot drift from what the terminal
 * would have shown.
 */
export function buildPromptSurfaceView(
  input: PromptSurfaceViewInput,
): PromptSurfaceView {
  const { options } = input;
  const offered: PromptSurfaceOption[] = [
    { id: "approve", label: APPROVE_OPTION },
    {
      id: "approveSession",
      label: options?.sessionLabel ?? APPROVE_FOR_SESSION_OPTION,
    },
    ...(options?.sessionWidth
      ? [
          {
            id: "approveSessionBoth",
            label: options.sessionWidth.label,
          } satisfies PromptSurfaceOption,
        ]
      : []),
    { id: "deny", label: DENY_OPTION },
    { id: "denyWithReason", label: DENY_WITH_REASON_OPTION, needsReason: true },
  ];
  return {
    version: 1,
    ...(input.requestId ? { requestId: input.requestId } : {}),
    title: input.title,
    message: input.message,
    request: input.request,
    agentName: input.agentName,
    options: offered,
    ...(options?.sessionScope
      ? {
          scopeChoice: {
            default: "subagent" as const,
            labels: {
              subagent: options.sessionScope.subagentLabel,
              servingSession: options.sessionScope.servingSessionLabel,
            },
          },
        }
      : {}),
  };
}

/** What a surface's answer stands for, or why it is not an answer at all. */
export type SurfaceAnswerReading =
  | { valid: true; decision: UnattributedDecision }
  | { valid: false; cause: string };

const SCOPES: readonly PromptSurfaceScope[] = ["subagent", "servingSession"];

/**
 * Read a surface's answer against the prompt it was handed.
 *
 * All-or-nothing: an option the prompt did not offer, a scope on an ask that
 * offered no scope choice, a reason on an option that takes none, or a
 * malformed field makes the whole answer invalid rather than a guessed
 * decision. The caller then falls through to the dialog, which is the fail-safe
 * direction for an answer nobody can trust.
 */
export function readPromptSurfaceAnswer(
  view: PromptSurfaceView,
  answer: unknown,
): SurfaceAnswerReading {
  const parsed = parseAnswer(view, answer);
  return "cause" in parsed
    ? { valid: false, cause: parsed.cause }
    : { valid: true, decision: decisionFor(parsed) };
}

/** An answer whose every field checked out against the prompt. */
interface ParsedAnswer {
  option: PromptSurfaceOption;
  scope?: PromptSurfaceScope;
  reason?: string;
}

function parseAnswer(
  view: PromptSurfaceView,
  answer: unknown,
): ParsedAnswer | { cause: string } {
  if (typeof answer !== "object" || answer === null) {
    return { cause: "the answer is not an object" };
  }
  const candidate = answer as Record<string, unknown>;
  const { optionId } = candidate;
  if (typeof optionId !== "string") {
    return { cause: "the answer has no option id" };
  }
  const option = view.options.find((entry) => entry.id === optionId);
  if (!option) {
    return {
      cause: `the answer names option '${optionId}', which was not offered`,
    };
  }

  const scope = readScope(view, option, candidate.scope);
  if (typeof scope === "object") return scope;

  const reason = readReason(option, candidate.reason);
  if (typeof reason === "object") return reason;

  return {
    option,
    ...(scope ? { scope } : {}),
    ...(reason ? { reason } : {}),
  };
}

function readScope(
  view: PromptSurfaceView,
  option: PromptSurfaceOption,
  value: unknown,
): PromptSurfaceScope | undefined | { cause: string } {
  const isSession =
    option.id === "approveSession" || option.id === "approveSessionBoth";
  if (value === undefined) {
    // A session option on an ask with a scope choice takes its declared default.
    return isSession ? view.scopeChoice?.default : undefined;
  }
  if (!isSession) {
    return { cause: `option '${option.id}' does not take a scope` };
  }
  const scope = SCOPES.find((entry) => entry === value);
  if (!scope) return { cause: `unknown scope '${describeScope(value)}'` };
  return view.scopeChoice
    ? scope
    : { cause: "this ask offers no scope choice" };
}

/** A rejected scope, rendered for the review log without stringifying an object. */
function describeScope(value: unknown): string {
  return typeof value === "string" ? value : typeof value;
}

function readReason(
  option: PromptSurfaceOption,
  value: unknown,
): string | undefined | { cause: string } {
  if (value === undefined) return undefined;
  if (!option.needsReason) {
    return { cause: `option '${option.id}' does not take a reason` };
  }
  if (typeof value !== "string") {
    return { cause: "the answer's reason is not a string" };
  }
  return value;
}

/**
 * The decision an answer stands for.
 *
 * Every branch routes through a builder the dialog itself uses, so a surface
 * answer cannot produce a state, a width, or a reason the dialog could not.
 */
function decisionFor(parsed: ParsedAnswer): UnattributedDecision {
  switch (parsed.option.id) {
    case "approve":
      return { approved: true, state: "approved" };
    case "approveSession":
      return sessionApproval(stateForScope(parsed.scope), "proven");
    case "approveSessionBoth":
      return sessionApproval(stateForScope(parsed.scope), "family");
    case "deny":
      return createDeniedPermissionDecision();
    case "denyWithReason":
      return createDeniedPermissionDecision(parsed.reason);
  }
}

function stateForScope(
  scope: PromptSurfaceScope | undefined,
): "approved_for_session" | "approved_for_serving_session" {
  return scope === "servingSession"
    ? "approved_for_serving_session"
    : "approved_for_session";
}
