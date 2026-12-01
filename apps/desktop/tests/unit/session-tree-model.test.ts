import { describe, expect, it } from "vitest";

import type { WorkspaceSession } from "@/lib/api/workspaces";
import { buildSessionForest, treeDescendantIds } from "@/components/session-tree/session-tree-model";

function session(sessionId: number, title: string, options: Partial<WorkspaceSession> = {}): WorkspaceSession {
  return {
    session_id: sessionId,
    workspace_id: 1,
    title,
    session_type: "user",
    sidebar_parent_session_id: null,
    unstarted: false,
    created_at: `2026-01-0${sessionId}T00:00:00.000Z`,
    updated_at: `2026-01-0${sessionId}T00:00:00.000Z`,
    ...options,
  };
}

function fork(sessionId: number, sourceSessionId: number, title = `Fork ${sessionId}`): WorkspaceSession {
  return session(sessionId, title, {
    session_type: "user_fork",
    sidebar_parent_session_id: sourceSessionId,
  });
}

describe("buildSessionForest", () => {
  it("builds an arbitrarily deep Fork tree and preserves sibling order", () => {
    const roots = buildSessionForest([
      fork(4, 2),
      fork(3, 1),
      fork(2, 1),
      fork(5, 2),
      session(1, "Mainline"),
    ]);

    expect(roots.map((node) => node.session_id)).toEqual([1]);
    expect(roots[0].children.map((node) => node.session_id)).toEqual([2, 3]);
    expect(roots[0].children[0].children.map((node) => node.session_id)).toEqual([4, 5]);
  });

  it("keeps missing-source and cyclic Forks visible as roots", () => {
    const roots = buildSessionForest([
      fork(2, 99),
      fork(3, 4),
      fork(4, 3),
    ]);

    expect(roots.map((node) => node.session_id).sort()).toEqual([2, 3, 4]);
    expect(roots.flatMap((node) => node.children)).toEqual([]);
  });
});

describe("session tree title", () => {
  const fullTitle = (title: string) => buildSessionForest([session(1, title)])[0].full_title;

  it("shows the backend title as is; capsules are projected before it is stored", () => {
    expect(fullTitle("notes.md 帮我优化这个文档")).toBe("notes.md 帮我优化这个文档");
  });

  it("falls back when the title has no visible text", () => {
    expect(fullTitle("   ")).toBe("新会话");
  });

  it("keeps long titles intact; the sidebar ellipsizes them by width", () => {
    const longTitle = "长标题".repeat(30);
    expect(fullTitle(longTitle)).toBe(longTitle);
  });
});

describe("treeDescendantIds", () => {
  it("collects forks of forks but not the node itself", () => {
    const [root] = buildSessionForest([session(1, "源会话"), fork(2, 1), fork(3, 2), fork(4, 1)]);
    expect(treeDescendantIds(root).sort()).toEqual([2, 3, 4]);
    expect(treeDescendantIds(root.children[0])).toEqual([3]);
  });
});
