import { describe, expect, it, vi } from "vitest";
import type { RequestPermissionOptions } from "#src/authority/permission-dialog";
import {
  buildPromptSurfaceView,
  configuredPromptSurface,
  type PromptSurface,
  type PromptSurfaceAnswer,
  PromptSurfaceRegistry,
  type PromptSurfaceView,
  readPromptSurfaceAnswer,
  resolvePromptSurface,
} from "#src/authority/prompt-surface";
import { makePromptPayload } from "#test/helpers/prompt-details-fixtures";

const REQUEST = makePromptPayload({
  kind: "path",
  request: {
    ...makePromptPayload().request,
    surface: "path",
    toolName: "read",
    value: "/repo/secret.txt",
    matchedPattern: null,
  },
}).request;

function view(
  options?: RequestPermissionOptions,
  requestId?: string,
): PromptSurfaceView {
  return buildPromptSurfaceView({
    ...(requestId ? { requestId } : {}),
    title: "Permission Required",
    message: "read : /repo/secret.txt",
    request: REQUEST,
    agentName: null,
    options,
  });
}

/** A surface double that records the ask it was handed. */
function fakeSurface(
  answer: PromptSurfaceAnswer | undefined | (() => Promise<never>),
): PromptSurface & { seen: PromptSurfaceView[] } {
  const seen: PromptSurfaceView[] = [];
  return {
    seen,
    present: async (handed) => {
      seen.push(handed);
      return typeof answer === "function" ? answer() : answer;
    },
  };
}

describe("PromptSurfaceRegistry", () => {
  it("keeps one surface per name and refuses a duplicate", () => {
    const registry = new PromptSurfaceRegistry();
    registry.register("desk", fakeSurface(undefined));
    expect(() => registry.register("desk", fakeSurface(undefined))).toThrow(
      "already registered for 'desk'",
    );
  });

  it("removes only the registration its disposer was issued for", () => {
    const registry = new PromptSurfaceRegistry();
    const first = fakeSurface(undefined);
    const dispose = registry.register("desk", first);
    expect(registry.get("desk")).toBe(first);
    dispose();
    expect(registry.get("desk")).toBeUndefined();

    const second = fakeSurface(undefined);
    registry.register("desk", second);
    // A stale disposer must not evict the registration that replaced it.
    dispose();
    expect(registry.get("desk")).toBe(second);
  });
});

describe("resolvePromptSurface", () => {
  it("resolves nothing when the operator configured nothing", () => {
    const registry = new PromptSurfaceRegistry();
    registry.register("desk", fakeSurface(undefined));
    expect(resolvePromptSurface(undefined, registry)).toBeUndefined();
    expect(resolvePromptSurface("", registry)).toBeUndefined();
  });

  it("resolves a name nothing registered to nothing, so the dialog asks", () => {
    expect(
      resolvePromptSurface("ghost", new PromptSurfaceRegistry()),
    ).toBeUndefined();
  });

  it("resolves the registered surface under its configured name", () => {
    const surface = fakeSurface(undefined);
    const registry = new PromptSurfaceRegistry();
    registry.register("desk", surface);
    expect(resolvePromptSurface("desk", registry)).toEqual({
      name: "desk",
      surface,
    });
  });
});

describe("configuredPromptSurface", () => {
  it("reports a vacant name once and then behaves as if unconfigured", () => {
    const logger = { review: vi.fn() };
    const reported = new Set<string>();
    const pref = () =>
      configuredPromptSurface(
        "ghost",
        new PromptSurfaceRegistry(),
        reported,
        logger,
      );

    expect(pref()).toEqual({});
    expect(pref()).toEqual({});
    expect(logger.review).toHaveBeenCalledTimes(1);
    expect(logger.review).toHaveBeenCalledWith("prompt_surface_vacant", {
      name: "ghost",
    });
  });

  it("resolves a registered surface without writing to the review log", () => {
    const logger = { review: vi.fn() };
    const surface = fakeSurface(undefined);
    const registry = new PromptSurfaceRegistry();
    registry.register("desk", surface);
    expect(
      configuredPromptSurface("desk", registry, new Set(), logger)
        .promptSurface,
    ).toEqual({ name: "desk", surface });
    expect(logger.review).not.toHaveBeenCalled();
  });

  it("says nothing at all when no surface is configured", () => {
    const logger = { review: vi.fn() };
    expect(
      configuredPromptSurface(
        undefined,
        new PromptSurfaceRegistry(),
        new Set(),
        logger,
      ),
    ).toEqual({});
    expect(logger.review).not.toHaveBeenCalled();
  });
});

describe("buildPromptSurfaceView", () => {
  it("offers the dialog's four options, in the dialog's order and wording", () => {
    expect(view().options).toEqual([
      { id: "approve", label: "Yes" },
      { id: "approveSession", label: "Yes, for this session" },
      { id: "deny", label: "No" },
      { id: "denyWithReason", label: "No, provide reason", needsReason: true },
    ]);
  });

  it("names the session grant the way the dialog names it, overrides included", () => {
    const offered = view({
      sessionLabel: "Yes, for this session (read /repo/*)",
      sessionWidth: { label: "Yes, both directions, for this session" },
    }).options;
    expect(offered.map((option) => option.id)).toEqual([
      "approve",
      "approveSession",
      "approveSessionBoth",
      "deny",
      "denyWithReason",
    ]);
    expect(offered[1]?.label).toBe("Yes, for this session (read /repo/*)");
    expect(offered[2]?.label).toBe("Yes, both directions, for this session");
  });

  it("carries the scope choice only when the ask offers one", () => {
    expect(view().scopeChoice).toBeUndefined();
    expect(
      view({
        sessionScope: {
          subagentLabel: "This subagent only",
          servingSessionLabel: "This whole session",
        },
      }).scopeChoice,
    ).toEqual({
      default: "subagent",
      labels: {
        subagent: "This subagent only",
        servingSession: "This whole session",
      },
    });
  });

  it("carries the ask's id only when the caller has one", () => {
    expect(view(undefined, "req-123").requestId).toBe("req-123");
    expect("requestId" in view()).toBe(false);
  });

  it("hands over the message, the facts and the asking agent unchanged", () => {
    const handed = view();
    expect(handed.message).toBe("read : /repo/secret.txt");
    expect(handed.request).toBe(REQUEST);
    expect(handed.agentName).toBeNull();
    expect(handed.version).toBe(1);
  });
});

describe("readPromptSurfaceAnswer", () => {
  it("maps each offered option onto the dialog's own decision", () => {
    expect(readPromptSurfaceAnswer(view(), { optionId: "approve" })).toEqual({
      valid: true,
      decision: { approved: true, state: "approved" },
    });
    expect(
      readPromptSurfaceAnswer(view(), { optionId: "approveSession" }),
    ).toEqual({
      valid: true,
      decision: { approved: true, state: "approved_for_session" },
    });
    expect(readPromptSurfaceAnswer(view(), { optionId: "deny" })).toEqual({
      valid: true,
      decision: { approved: false, state: "denied" },
    });
    expect(
      readPromptSurfaceAnswer(view(), {
        optionId: "denyWithReason",
        reason: "  not this file  ",
      }),
    ).toEqual({
      valid: true,
      decision: {
        approved: false,
        state: "denied_with_reason",
        denialReason: "not this file",
      },
    });
  });

  it("takes the answer's reason only on the option that accepts one", () => {
    expect(
      readPromptSurfaceAnswer(view(), { optionId: "denyWithReason" }),
    ).toEqual({ valid: true, decision: { approved: false, state: "denied" } });
    expect(
      readPromptSurfaceAnswer(view(), { optionId: "deny", reason: "because" }),
    ).toEqual({ valid: false, cause: "option 'deny' does not take a reason" });
  });

  it("grants the wider width only when the prompt offered it", () => {
    const wide = view({ sessionWidth: { label: "Yes, both directions" } });
    expect(
      readPromptSurfaceAnswer(wide, { optionId: "approveSessionBoth" }),
    ).toEqual({
      valid: true,
      decision: {
        approved: true,
        state: "approved_for_session",
        sessionGrantWidth: "family",
      },
    });
    expect(
      readPromptSurfaceAnswer(view(), { optionId: "approveSessionBoth" }),
    ).toEqual({
      valid: false,
      cause:
        "the answer names option 'approveSessionBoth', which was not offered",
    });
  });

  it("scopes a session grant to the session the answer names", () => {
    const scoped = view({
      sessionScope: {
        subagentLabel: "This subagent only",
        servingSessionLabel: "This whole session",
      },
    });
    expect(
      readPromptSurfaceAnswer(scoped, {
        optionId: "approveSession",
        scope: "servingSession",
      }),
    ).toEqual({
      valid: true,
      decision: { approved: true, state: "approved_for_serving_session" },
    });
    // Absent a scope, the ask's declared default is the least-privilege one.
    expect(
      readPromptSurfaceAnswer(scoped, { optionId: "approveSession" }),
    ).toEqual({
      valid: true,
      decision: { approved: true, state: "approved_for_session" },
    });
  });

  it("refuses a scope the ask did not offer, rather than guessing one", () => {
    expect(
      readPromptSurfaceAnswer(view(), {
        optionId: "approveSession",
        scope: "servingSession",
      }),
    ).toEqual({ valid: false, cause: "this ask offers no scope choice" });
    const scoped = view({
      sessionScope: {
        subagentLabel: "This subagent only",
        servingSessionLabel: "This whole session",
      },
    });
    expect(
      readPromptSurfaceAnswer(scoped, {
        optionId: "approveSession",
        scope: "everything",
      }),
    ).toEqual({ valid: false, cause: "unknown scope 'everything'" });
    expect(
      readPromptSurfaceAnswer(scoped, {
        optionId: "approve",
        scope: "subagent",
      }),
    ).toEqual({
      valid: false,
      cause: "option 'approve' does not take a scope",
    });
  });

  it("refuses anything that is not one of the offered answers", () => {
    for (const answer of [
      undefined,
      null,
      "approve",
      {},
      { optionId: 7 },
      { optionId: "approveEverything" },
      { optionId: "denyWithReason", reason: 7 },
    ]) {
      expect(readPromptSurfaceAnswer(view(), answer).valid).toBe(false);
    }
  });
});
