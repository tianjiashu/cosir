import { afterEach, describe, expect, it, vi } from "vitest";

import type { HostPlatformId } from "@/electron/shared/host-contract";

// 路径规则按平台定（`LocalPath`）：每个用例显式声明平台，缺省 Linux，不随跑测试的机器变。
const host = vi.hoisted(() => ({ platform: "linux" as HostPlatformId }));
vi.mock("@/lib/host-platform/current-platform", async () => {
  const { HostPlatform } = await import("@/electron/shared/host-platform");
  return { currentPlatform: () => HostPlatform.of(host.platform) };
});
vi.mock("@/lib/desktop-host", () => ({ desktopHost: { homeDir: "/home/u" } }));

import { inlineCodeLink, resolvePathText, resolveLink, resolveToolPath, toWorkspacePath } from "@/lib/links/resolve-link";

afterEach(() => {
  host.platform = "linux";
});

const repo = { workspaceRoot: "/repo" };

describe("toWorkspacePath", () => {
  it("keeps workspace-relative paths and normalizes dot segments", () => {
    expect(toWorkspacePath("/repo", "src/app.ts")).toBe("src/app.ts");
    expect(toWorkspacePath("/repo", "./src/../lib/a.ts")).toBe("lib/a.ts");
  });

  it("maps absolute paths inside the workspace and rejects the rest", () => {
    expect(toWorkspacePath("/repo/", "/repo/src/app.ts")).toBe("src/app.ts");
    expect(toWorkspacePath("/repo", "/repository/a.ts")).toBeNull();
    expect(toWorkspacePath("/repo", "/etc/passwd")).toBeNull();
    expect(toWorkspacePath("/repo", "../outside.ts")).toBeNull();
    expect(toWorkspacePath("/repo", "  ")).toBeNull();
  });

  // 目的：工作区根本身也是工作区里的位置（目录），不是工作区外；潜在缺陷：根被当成本机路径另开标签。
  it("maps the workspace root itself to \"\" and relative paths that walk back in", () => {
    expect(toWorkspacePath("/repo", "/repo")).toBe("");
    expect(toWorkspacePath("/repo", "/repo/")).toBe("");
    expect(toWorkspacePath("/repo", ".")).toBe("");
    expect(toWorkspacePath("/repo", "../repo/a.ts")).toBe("a.ts");
  });

  it("accepts Windows paths regardless of separator and drive case", () => {
    host.platform = "win32";
    expect(toWorkspacePath("C:\\work\\repo", "c:\\work\\repo\\src\\app.ts")).toBe("src/app.ts");
    expect(toWorkspacePath("C:\\work\\repo", "src\\app.ts")).toBe("src/app.ts");
  });
});

describe("resolveLink", () => {
  it("reads line numbers from the #L fragment and tolerates :line suffixes", () => {
    expect(resolveLink("src/app.ts#L42", repo)).toEqual({ kind: "workspace", path: "src/app.ts", directory: false, lines: { start: 42, end: 42 } });
    expect(resolveLink("src/app.ts#L42-L60", repo)).toMatchObject({ lines: { start: 42, end: 60 } });
    expect(resolveLink("src/app.ts#L42-60", repo)).toMatchObject({ lines: { start: 42, end: 60 } });
    expect(resolveLink("src/app.ts:42:7", repo)).toMatchObject({ path: "src/app.ts", lines: { start: 42, end: 42 } });
    expect(resolveLink("/repo/src/app.ts:3", repo)).toMatchObject({ path: "src/app.ts", lines: { start: 3, end: 3 } });
    expect(resolveLink("docs/guide.md#install", repo)).toEqual({ kind: "workspace", path: "docs/guide.md", directory: false });
  });

  it("decodes percent-encoded Markdown hrefs and recognizes directories", () => {
    expect(resolveLink("src/sp%20ace%E4%B8%AD.ts", repo)).toMatchObject({ path: "src/sp ace中.ts" });
    expect(resolveLink("apps/desktop/", repo)).toEqual({ kind: "workspace", path: "apps/desktop", directory: true });
  });

  it("no longer treats legacy reference schemes as workspace paths", () => {
    // 引用已是正文里的胶囊标签（`<ref path=… />`），不再是 Markdown 链接地址。
    for (const href of ["cosir-file:src/a.ts#L3-L5", "cosir-dir:src", "cosir-snippet:a.py", "cosir-excerpt:README.md"]) {
      expect(resolveLink(href, repo)).toBeNull();
    }
    // 普通路径里恰好以 cosir- 开头的文件名照常解析。
    expect(resolveLink("cosir-notes/a.md", repo)).toMatchObject({ path: "cosir-notes/a.md" });
  });

  it("classifies web links as public sites, local or LAN servers, or mail", () => {
    expect(resolveLink("https://example.com/a", repo)).toEqual({ kind: "web", url: "https://example.com/a", reach: "public", host: "example.com" });
    expect(resolveLink("http://localhost:5173/", repo)).toMatchObject({ reach: "local" });
    expect(resolveLink("http://127.0.0.1:8000", { workspaceRoot: null })).toMatchObject({ reach: "local" });
    expect(resolveLink("http://app.localhost", repo)).toMatchObject({ reach: "local" });
    expect(resolveLink("http://192.168.1.5:5173", repo)).toMatchObject({ reach: "local", host: "192.168.1.5" });
    expect(resolveLink("mailto:a@b.c", repo)).toMatchObject({ kind: "web", reach: "mail", host: null });
  });

  it("treats only hosts that are certainly off the internet as local", () => {
    const reach = (url: string) => (resolveLink(url, repo) as { reach: string }).reach;
    expect((resolveLink("https://user:secret@GitHub.com/a", repo) as { host: string }).host).toBe("github.com");
    for (const url of ["https://fcbarcelona.com", "https://8.8.8.8"]) expect(reach(url)).toBe("public");
    for (const url of [
      "http://localhost:5173", "http://127.0.0.1", "http://10.0.0.8", "http://172.20.1.1", "http://192.168.1.2",
      "http://169.254.169.254", "http://[fd00::1]", "http://wiki/page", "http://printer.local",
    ]) {
      expect(reach(url)).toBe("local");
    }
  });

  it("rejects other protocols, anchors and relative paths escaping the workspace", () => {
    for (const href of ["javascript:alert(1)", "file:///etc/passwd", "file:///tmp/a.html", "vscode://x", "#", "//cdn.example.com/a.js", "../outside.ts"]) {
      expect(resolveLink(href, repo)).toBeNull();
    }
  });

  // 目的：工作区外的绝对路径（文件或目录）能点开，同一位置只有一种写法；潜在缺陷：换种写法开出第二个标签，
  // 末尾带 `/` 的目录变成纯文字，相对路径越界被当成本机路径。
  it("absolute paths outside the workspace are local paths with one canonical spelling", () => {
    expect(resolveLink("/Users/me/Downloads/", repo)).toEqual({ kind: "local-path", path: "/Users/me/Downloads" });
    expect(resolveLink("/etc/passwd", repo)).toEqual({ kind: "local-path", path: "/etc/passwd" });
    expect(resolveLink("/tmp//x/../notes.md#L4", repo)).toEqual({ kind: "local-path", path: "/tmp/notes.md", lines: { start: 4, end: 4 } });
    // 本机文档里的相对链接按文档所在的绝对目录解析；落回工作区里的仍是工作区路径。
    expect(resolveLink("img/a.png", { ...repo, documentDir: "/tmp/docs" })).toEqual({ kind: "local-path", path: "/tmp/docs/img/a.png" });
    expect(resolveLink("../../repo/src/a.ts", { ...repo, documentDir: "/tmp/docs" })).toEqual({ kind: "workspace", path: "src/a.ts", directory: false });
  });

  it("treats fragments as anchors inside the same document", () => {
    expect(resolveLink("#user-content-fn-1", repo)).toEqual({ kind: "anchor", id: "user-content-fn-1" });
    expect(resolveLink("#%E5%AE%89%E8%A3%85", { workspaceRoot: null })).toEqual({ kind: "anchor", id: "安装" });
  });

  it("only resolves web links without a workspace", () => {
    expect(resolveLink("src/app.ts", { workspaceRoot: null })).toBeNull();
    expect(resolveLink("cosir-file:src/a.ts", { workspaceRoot: null })).toBeNull();
    expect(resolveLink("cosir-file:src/a.ts", repo)).toBeNull();
  });

  it("resolves document links against the document directory, with / meaning the workspace root", () => {
    const doc = { workspaceRoot: "/repo", documentDir: "docs/plan" };
    expect(resolveLink("./b.md", doc)).toMatchObject({ path: "docs/plan/b.md" });
    expect(resolveLink("../a.md#L2", doc)).toMatchObject({ path: "docs/a.md", lines: { start: 2, end: 2 } });
    expect(resolveLink("/README.md", doc)).toMatchObject({ path: "README.md" });
    expect(resolveLink("/repo/src/a.ts", doc)).toMatchObject({ path: "src/a.ts" });
    expect(resolveLink("../../../x.md", doc)).toBeNull();
    expect(resolveLink("b.md", { workspaceRoot: "/repo", documentDir: "" })).toMatchObject({ path: "b.md" });
  });

  // 目的：Agent 说「生成了 report.html」时点一下就能看到渲染结果，工作区内外都可以；潜在缺陷：只能看源码，或工作区外点不了。
  it("opens local HTML files as pages, keeping line-numbered links as code", () => {
    expect(resolveLink("out/report.html", repo)).toEqual({
      kind: "page",
      url: "file:///repo/out/report.html",
      path: "/repo/out/report.html",
      workspace: { kind: "workspace", path: "out/report.html", directory: false },
    });
    expect(resolveLink("/Users/x/测试/a.HTM", repo)).toMatchObject({ kind: "page", url: "file:///Users/x/%E6%B5%8B%E8%AF%95/a.HTM", workspace: null });
    expect(resolveLink("out/report.html#L3", repo)).toMatchObject({ kind: "workspace", path: "out/report.html" });
  });

  it("accepts Windows drive paths inside the workspace and outside it as pages", () => {
    host.platform = "win32";
    expect(resolveLink("C:\\repo\\src\\a.ts:9", { workspaceRoot: "C:\\repo" })).toMatchObject({ path: "src/a.ts", lines: { start: 9, end: 9 } });
    expect(resolveLink("C:\\site\\index.html", { workspaceRoot: "C:\\repo" })).toEqual({
      kind: "page", url: "file:///C:/site/index.html", path: "C:\\site\\index.html", workspace: null,
    });
  });

  // 目的：盘符写法只在 Windows 上是路径；潜在缺陷：macOS / Linux 上把 `C:\x` 当成本机绝对路径或工作区文件名。
  it("treats drive spellings as an unknown scheme off Windows", () => {
    expect(resolveLink("C:\\site\\index.html", repo)).toBeNull();
    expect(resolveLink("C:/x/a.ts", repo)).toBeNull();
  });
});

describe("inlineCodeLink", () => {
  it("recognizes file paths with optional line suffixes", () => {
    expect(inlineCodeLink("src/app.ts:42", { workspaceRoot: "/repo" })).toMatchObject({ path: "src/app.ts", lines: { start: 42, end: 42 } });
    expect(inlineCodeLink("src/app.ts:42:7", { workspaceRoot: "/repo" })).toMatchObject({ path: "src/app.ts" });
    expect(inlineCodeLink("README.md", { workspaceRoot: "/repo" })).toMatchObject({ kind: "filename-search", query: "README.md" });
    expect(inlineCodeLink("/repo/apps/main.py", { workspaceRoot: "/repo" })).toMatchObject({ path: "apps/main.py" });
  });

  it("keeps filename search separate from file addresses", () => {
    // 不知道目录，不构造根目录候选。
    expect(inlineCodeLink("session.ts", { workspaceRoot: "/repo" })).toMatchObject({ kind: "filename-search", query: "session.ts" });
    expect(inlineCodeLink("src/session.ts", { workspaceRoot: "/repo" })).toMatchObject({ kind: "workspace", path: "src/session.ts" });
  });

  it("ignores code that only looks path-like", () => {
    for (const text of ["obj.method", "text/plain", "/api/sessions", "https://example.com/a.ts", "npm run dev", ".gitignore"]) {
      expect(inlineCodeLink(text, { workspaceRoot: "/repo" })).toBeNull();
    }
    expect(inlineCodeLink("src/app.ts", { workspaceRoot: null })).toBeNull();
  });
});

it("distinguishes raw paths from URL addresses and carries document context", () => {
  const base = { workspaceRoot: "/repo", documentDir: "docs" };
  expect(resolvePathText("./a%41#.md:3", base)).toMatchObject({ path: "docs/a%41#.md", lines: { start: 3, end: 3 } });
  expect(resolveLink("./a%2541%23.md#L3", base)).toEqual(resolvePathText("./a%41#.md:3", base));
  expect(inlineCodeLink("./子目录/说明.md", base)).toMatchObject({ path: "docs/子目录/说明.md" });
  expect(inlineCodeLink("API.md:42", base)).toEqual({ kind: "filename-search", query: "API.md", lines: { start: 42, end: 42 } });
});

describe("home directory (~)", () => {
  const home = { workspaceRoot: "/home/u/repo" };

  it("expands a leading ~ before judging the workspace boundary", () => {
    expect(toWorkspacePath("/home/u/repo", "~/repo/src/a.ts")).toBe("src/a.ts");
    expect(toWorkspacePath("/home/u/repo", "~/.agents/skills/x/SKILL.md")).toBeNull();
    expect(resolveLink("~/repo/src/a.ts#L3", home)).toEqual({ kind: "workspace", path: "src/a.ts", directory: false, lines: { start: 3, end: 3 } });
    expect(resolveLink("~/.agents/skills/x/SKILL.md", home)).toEqual({ kind: "local-path", path: "/home/u/.agents/skills/x/SKILL.md" });
    expect(inlineCodeLink("~/.agents/skills/x/SKILL.md", home)).toBeNull();
    expect(resolvePathText("~/repo/a.md:2", home)).toEqual({ kind: "workspace", path: "a.md", directory: false, lines: { start: 2, end: 2 } });
  });

  it("opens home html files as pages", () => {
    expect(resolveLink("~/report.html", home)).toEqual({ kind: "page", url: "file:///home/u/report.html", path: "/home/u/report.html", workspace: null });
  });

  it("leaves other tilde forms relative", () => {
    expect(toWorkspacePath("/home/u/repo", "~user/a.ts")).toBe("~user/a.ts");
    expect(toWorkspacePath("/home/u/repo", "src/~/a.ts")).toBe("src/~/a.ts");
  });
});

// 目的：同一个本机位置只按一个口径认归属——先规范化，再判是否落在工作区里（AGENTS：工作区内的绝对路径一律归「文件」）；
// 潜在缺陷：换种写法的工作区路径进了本机标签（「添加到对话」产出 `<file>` 而不是 `<ref>`），网页文件没有文件浏览器退路，
// 或大小写敏感的平台上把另一个目录当成工作区。
describe("workspace ownership after normalizing", () => {
  const workspace = { workspaceRoot: "/Users/me/repo" };

  it("spellings with .., // and . that land inside the workspace are workspace paths", () => {
    for (const href of ["/Users/me/other/../repo/src/a.ts", "/Users/me//repo/src/a.ts", "/Users/me/./repo/src/a.ts"])
      expect(resolveLink(href, workspace), href).toEqual({ kind: "workspace", path: "src/a.ts", directory: false });
    expect(resolveLink("../repo/src/a.ts", { ...workspace, documentDir: "/Users/me/notes" })).toEqual({ kind: "workspace", path: "src/a.ts", directory: false });
  });

  it("the workspace root itself is the workspace root directory", () => {
    for (const href of ["/Users/me/repo", "/Users/me/repo/", "/Users/me/repo#L3"])
      expect(resolveLink(href, workspace), href).toEqual({ kind: "workspace", path: "", directory: true });
  });

  it("pages reached through another spelling keep their file-browser fallback", () => {
    expect(resolveLink("/Users/me/other/../repo/out/a.html", workspace)).toEqual({
      kind: "page",
      url: "file:///Users/me/repo/out/a.html",
      path: "/Users/me/repo/out/a.html",
      workspace: { kind: "workspace", path: "out/a.html", directory: false },
    });
  });

  // 工作区文档里 `/` 开头按仓库文档惯例指工作区根（有意保留）；同一个链接在对话里是本机路径。
  it("keeps the workspace-document convention for leading /", () => {
    const href = "/Users/me/notes/todo.md";
    expect(resolveLink(href, workspace)).toEqual({ kind: "local-path", path: href });
    expect(resolveLink(href, { ...workspace, documentDir: "docs" })).toEqual({ kind: "workspace", path: "Users/me/notes/todo.md", directory: false });
    expect(resolveLink("/docs/a.md", { ...workspace, documentDir: "guide" })).toEqual({ kind: "workspace", path: "docs/a.md", directory: false });
  });

  it("Linux compares case-sensitively; macOS does not", () => {
    const linux = { workspaceRoot: "/home/me/repo" };
    expect(resolveLink("/home/me/Repo/a.ts", linux)).toEqual({ kind: "local-path", path: "/home/me/Repo/a.ts" });
    expect(resolvePathText("/home/me/Repo/a.ts", linux)).toBeNull();
    host.platform = "darwin";
    expect(resolveLink("/users/ME/Repo/a.ts", workspace)).toEqual({ kind: "workspace", path: "a.ts", directory: false });
  });

  it("Windows: drive case, separators, UNC and \\\\?\\ all name the same place", () => {
    host.platform = "win32";
    const drive = { workspaceRoot: String.raw`C:\Users\me\repo` };
    for (const href of [String.raw`c:\users\ME\repo\src\a.ts`, "C:/Users/me/other/../repo/src/a.ts", String.raw`\\?\C:\Users\me\repo\src\a.ts`])
      expect(resolveLink(href, drive), href).toEqual({ kind: "workspace", path: "src/a.ts", directory: false });
    expect(resolveLink("C:\\Users\\me\\repo\\", drive)).toEqual({ kind: "workspace", path: "", directory: true });
    expect(resolveLink(String.raw`D:\notes\a.md`, drive)).toEqual({ kind: "local-path", path: "D:/notes/a.md" });
    // UNC 是确定的位置，不被拼到本机文档目录下；不带盘符的 `\x` 不是确定的位置，不给链接。
    expect(resolveLink(String.raw`\\server\share\a.ts`, { ...drive, documentDir: "C:/Users/me/notes" })).toEqual({ kind: "local-path", path: "//server/share/a.ts" });
    expect(resolveLink(String.raw`\\?\UNC\server\share\a.ts`, drive)).toEqual({ kind: "local-path", path: "//server/share/a.ts" });
    expect(resolveLink(String.raw`\Windows\a.ts`, drive)).toBeNull();
    const unc = { workspaceRoot: String.raw`\\server\share\repo` };
    expect(resolveLink(String.raw`\\server\share\repo\a.ts`, unc)).toEqual({ kind: "workspace", path: "a.ts", directory: false });
    expect(toWorkspacePath(unc.workspaceRoot, "//SERVER/share/repo/b.ts")).toBe("b.ts");
  });
});

// 目的：工具读写的文件在行尾能打开，工作区外的进本机标签；潜在缺陷：读工作区外文件的调用行没有「打开」、
// 字面路径里的 `#`、`:12` 被当成行号或片段、`.html` 被送进浏览器而不是文件浏览器。
describe("resolveToolPath", () => {
  it("opens workspace files in the file browser and the rest in the local tab", () => {
    const lines = { start: 3, end: 5 };
    expect(resolveToolPath("src/a.ts", "/home/u/repo", lines)).toEqual({ kind: "workspace", path: "src/a.ts", directory: false, lines });
    expect(resolveToolPath("/etc/hosts", "/home/u/repo", lines)).toEqual({ kind: "local-path", path: "/etc/hosts", lines });
    expect(resolveToolPath("~/notes/a.md", "/home/u/repo")).toEqual({ kind: "local-path", path: "/home/u/notes/a.md" });
    expect(resolveToolPath("~/repo/b.ts", "/home/u/repo")).toEqual({ kind: "workspace", path: "b.ts", directory: false });
  });

  it("treats the path literally and has no place for a relative path outside the workspace", () => {
    expect(resolveToolPath("docs/page.html", "/home/u/repo")).toEqual({ kind: "workspace", path: "docs/page.html", directory: false });
    expect(resolveToolPath("a#b:12.txt", "/home/u/repo")).toEqual({ kind: "workspace", path: "a#b:12.txt", directory: false });
    expect(resolveToolPath("../outside.ts", "/home/u/repo")).toBeNull();
    expect(resolveToolPath("  ", "/home/u/repo")).toBeNull();
  });
});
