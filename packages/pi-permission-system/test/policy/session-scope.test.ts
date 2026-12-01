/**
 * Session-scoped path patterns: the `{session_id}` token in a policy pattern,
 * and `$PI_SESSION_ID` in the bash path projection that makes a path scoped
 * that way visible to the gate at all.
 *
 * The two halves are tested together because a rule is only enforceable when
 * both sides agree: the pattern expands to this session's id at composition,
 * and the command's path resolves to the same directory at projection.
 */
import { homedir } from "node:os";
import { describe, expect, it } from "vitest";
import { BashProgram } from "#src/access-intent/bash/program";
import { posixPathFlavor } from "#src/path/path-flavor";
import { PathNormalizer } from "#src/path/path-normalizer";
import type { PermissionManager } from "#src/policy/permission-manager";
import { evaluate } from "#src/policy/rule";
import { expandSessionToken } from "#src/policy/session-token";
import type { ScopeConfig } from "#src/types";
import { createInMemoryGlobalManager } from "#test/helpers/manager-harness";

const ME = "c8467383-907d-484a-9252-16564ee2139f";
const OTHER = "11111111-2222-3333-4444-555555555555";
const HOME = homedir();
const CWD = "/home/example/project";
const SESSION_DIR = `${HOME}/.cache/tmp/pi/${ME}`;

/** A policy that grants only the session's own temp tree, by pattern. */
const SESSION_SCOPED: ScopeConfig = {
  permission: {
    "*": "allow",
    external_directory_read: { "*": "allow" },
    external_directory_write: {
      "*": "ask",
      "~/.cache/tmp/pi/{session_id}": "allow",
      "~/.cache/tmp/pi/{session_id}/*": "allow",
    },
  },
};

const RANK: Record<string, number> = { allow: 1, ask: 2, deny: 3 };

/** The worst action any write surface takes for `path`. */
function decide(manager: PermissionManager, path: string): string {
  const rules = manager.getComposedConfigRules();
  let worst = "allow";
  for (const surface of [
    "external_directory_read",
    "external_directory_write",
  ]) {
    const rule = evaluate(surface, path, rules, posixPathFlavor, "allow");
    if ((RANK[rule.action] ?? 0) > (RANK[worst] ?? 0)) worst = rule.action;
  }
  return worst;
}

describe("expandSessionToken", () => {
  it("replaces the token with an id-shaped session id", () => {
    expect(expandSessionToken("~/x/{session_id}/*", ME)).toBe(`~/x/${ME}/*`);
  });

  it("leaves a pattern without the token alone", () => {
    expect(expandSessionToken("~/x/*", ME)).toBe("~/x/*");
  });

  it("leaves the token inert without a session id", () => {
    expect(expandSessionToken("~/x/{session_id}/*", null)).toBe(
      "~/x/{session_id}/*",
    );
  });

  it("refuses an id carrying wildcard syntax", () => {
    expect(expandSessionToken("~/x/{session_id}/*", "*")).toBe(
      "~/x/{session_id}/*",
    );
  });

  it("refuses an id carrying a traversal", () => {
    expect(expandSessionToken("~/x/{session_id}/*", "../..")).toBe(
      "~/x/{session_id}/*",
    );
  });
});

describe("session-scoped policy decisions", () => {
  function managerForSession(sessionId: string | null): PermissionManager {
    const manager = createInMemoryGlobalManager(SESSION_SCOPED);
    manager.configureForSession(sessionId);
    return manager;
  }

  it("allows the session's own directory entry, child and nested paths", () => {
    const manager = managerForSession(ME);
    expect(decide(manager, SESSION_DIR)).toBe("allow");
    expect(decide(manager, `${SESSION_DIR}/a.txt`)).toBe("allow");
    expect(decide(manager, `${SESSION_DIR}/a/b/c.log`)).toBe("allow");
  });

  it("still asks for a sibling session's directory", () => {
    expect(
      decide(managerForSession(ME), `${HOME}/.cache/tmp/pi/${OTHER}/x`),
    ).toBe("ask");
  });

  it("still asks outside the session's tree", () => {
    const manager = managerForSession(ME);
    expect(decide(manager, `${HOME}/.cache/tmp/legacy/x`)).toBe("ask");
    expect(decide(manager, `${HOME}/.cache/tmp`)).toBe("ask");
  });

  it("is fail-closed when the session has no id", () => {
    expect(decide(managerForSession(null), `${SESSION_DIR}/a.txt`)).toBe("ask");
  });

  it("composes the pattern with the id expanded", () => {
    expect(
      managerForSession(ME)
        .getComposedConfigRules()
        .filter((rule) => rule.pattern.includes(".cache/tmp/pi/"))
        .map((rule) => rule.pattern),
    ).toEqual([`~/.cache/tmp/pi/${ME}`, `~/.cache/tmp/pi/${ME}/*`]);
  });
});

describe("$PI_SESSION_ID in the bash path projection", () => {
  const normalizer = new PathNormalizer(posixPathFlavor, CWD);
  const command = 'echo x > "$HOME/.cache/tmp/pi/$PI_SESSION_ID/a.txt"';

  async function projected(
    shellCommand: string,
    sessionId: string | null,
  ): Promise<string> {
    const program = await BashProgram.parse(shellCommand, normalizer, {
      sessionId,
    });
    const values = program
      .pathRuleCandidates()
      .flatMap((candidate) => candidate.path.matchValues());
    const found =
      values.find((value) => value.includes(".cache/tmp/pi/")) ?? values.at(0);
    if (found === undefined) {
      throw new Error(`no path candidates for: ${shellCommand}`);
    }
    return found;
  }

  it("resolves to the session's own directory", async () => {
    expect(await projected(command, ME)).toBe(`${SESSION_DIR}/a.txt`);
  });

  it("stays literal when the session has no id", async () => {
    expect(await projected(command, null)).toBe(
      `${HOME}/.cache/tmp/pi/$PI_SESSION_ID/a.txt`,
    );
  });

  it("stays literal when the command rebinds the name", async () => {
    expect(await projected(`PI_SESSION_ID=${OTHER}; ${command}`, ME)).toBe(
      `${HOME}/.cache/tmp/pi/$PI_SESSION_ID/a.txt`,
    );
  });

  it("does not project a path reached through an alias", async () => {
    expect(
      await projected(
        'T="$HOME/.cache/tmp/pi/$PI_SESSION_ID"; echo x > "$T/a.txt"',
        ME,
      ),
    ).toBe(`${CWD}/$T/a.txt`);
  });
});
