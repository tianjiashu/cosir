import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), info: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/lib/logging/frontend-log", () => ({ frontendLog: vi.fn() }));
vi.mock("@/lib/notify", () => ({ notify: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/host-platform/current-platform", async () => {
  const { HostPlatform } = await import("@/electron/shared/host-platform");
  return { currentPlatform: () => HostPlatform.of("darwin") };
});
// 工作区引用插入前读一次文件信息：用例控制它何时、是否成功返回。
const files = vi.hoisted(() => ({
  getFileInfo: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({})),
  getDirectory: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({})),
}));
vi.mock("@/lib/api/workspace-files", () => files);

import { AddToConversationProvider, useAddToConversation, type AddToConversation, type ConversationItem } from "@/components/add-to-conversation/add-to-conversation";
import { ComposerImages } from "@/components/composer/composer-images";
import { addComposerFiles } from "@/components/composer/assistant-composer-attachments";
import { MAX_IMAGES_PER_MESSAGE } from "@/lib/assistant/attachments/attachment-upload";
import { FileEntryActions } from "@/lib/files/file-entry-actions";
import { WorkspaceFileScope } from "@/lib/files/file-scope";
import { NO_CONVERSATION_REASON } from "@/lib/object-actions/conversation-sink";
import { ObjectAction, ObjectSubmenu, type ObjectMenuEntry } from "@/lib/object-actions/object-action";
import { ObjectActions } from "@/lib/object-actions/object-actions";

/**
 * 对抗测试 A · 不变量 1「同一对象处处同一组动作」与不变量 2「添加到对话唯一通道」。
 *
 * 单测环境没有 DOM、也没有桌面宿主（`desktopHost` 为 null，等同浏览器开发模式），所以「无宿主时入口不出现」直接用真实模块测。
 */

function channel(target: string | null, workspaceId: number | null): AddToConversation {
  let captured: AddToConversation | null = null;
  function Probe() {
    captured = useAddToConversation();
    return null;
  }
  renderToStaticMarkup(
    <AddToConversationProvider target={target} workspaceId={workspaceId} workspaceRoot="/repo" workspaceName="repo">
      <Probe />
    </AddToConversationProvider>,
  );
  return captured!;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const ref = (path: string): ConversationItem => ({ kind: "ref", path });

beforeEach(() => {
  vi.clearAllMocks();
  files.getFileInfo.mockImplementation(async () => ({}));
});

// 不变量 2：不可添加时给原因，绝不静默失败，也不插进别的会话。
describe("添加到对话：拒绝路径", () => {
  it("没有前台会话：不调用任何接收方，提示原因", async () => {
    const sink = channel(null, 3);
    const receiver = vi.fn();
    sink.register("session:1", receiver);
    await sink.add(null, [{ kind: "image", src: "data:image/png;base64,AA", name: "a.png" }]);
    expect(receiver).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith("先打开一个会话");
  });

  it("只剩后台保活会话的输入框登记着：不插进看不见的会话，提示原因", async () => {
    const sink = channel("session:2", 3);
    const hidden = vi.fn();
    sink.register("session:1", hidden);
    await sink.add(null, [ref("a.py")]);
    expect(hidden).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("别的工作区的文件：不插入、不读文件，提示「属于另一个工作区」", async () => {
    const sink = channel("session:1", 3);
    const receiver = vi.fn();
    sink.register("session:1", receiver);
    await sink.add(4, [ref("a.py")]);
    expect(receiver).not.toHaveBeenCalled();
    expect(files.getFileInfo).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith("这个文件属于另一个工作区");
  });

  it("一批里有不存在的引用：存在的照常插入，不存在的逐条说明，不整批失败", async () => {
    const sink = channel("session:1", 3);
    const receiver = vi.fn();
    sink.register("session:1", receiver);
    files.getFileInfo.mockImplementation(async (_scope, path) => {
      if (path === "gone.py") throw new Error("文件不存在");
      return {};
    });
    await sink.add(3, [ref("a.py"), ref("gone.py"), ref("b.py")]);
    expect(receiver).toHaveBeenCalledExactlyOnceWith([ref("a.py"), ref("b.py")]);
    expect(String(toast.error.mock.calls[0]![0])).toContain("gone.py");
  });

  it("图片与摘录不绑工作区：工作区还在加载也能加，原样交给接收方", async () => {
    const sink = channel("session:1", null);
    const receiver = vi.fn();
    sink.register("session:1", receiver);
    const items: ConversationItem[] = [
      { kind: "image", src: "data:image/png;base64,AA", name: "网页截图.jpg" },
      { kind: "quote", source: "web", url: "https://e.com", text: "a" },
    ];
    await sink.add(null, items);
    expect(receiver).toHaveBeenCalledExactlyOnceWith(items);
  });

  // 缺陷：`add` 只在开头确认一次接收方（add-to-conversation.tsx 的 `destination`），随后逐条 await 读文件信息；
  // 这期间用户切走会话（输入框随之注销，`register` 返回的清理已执行），读完仍调用已注销的那个接收方——引用被插进
  // 用户此刻看不见的会话草稿（保活的会话），违背「再次确认目标输入框仍在（可能刚切走），不在就提示原因」。
  it("会话切走后才读完文件信息：迟到的添加不进已注销的输入框，而是提示原因", async () => {
    const sink = channel("session:1", 3);
    const receiver = vi.fn();
    const unregister = sink.register("session:1", receiver);
    const info = deferred<unknown>();
    files.getFileInfo.mockImplementation(() => info.promise);
    const adding = sink.add(3, [ref("a.py")]);
    // 用户切到别的会话：输入框的登记随之撤掉。
    unregister();
    info.resolve({});
    await adding;
    expect(receiver).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalled();
  });
});

// 不变量 2：图片受每条消息 20 张上限约束——不论一次加几张、分几次加。
describe("添加到对话：图片上限", () => {
  const PNG = "data:image/png;base64,iVBORw0KGgo=";
  /** 像真实输入框一样，图片添加是异步的、数量在添加完成后才变。 */
  function realisticSink(existing: number) {
    const images: File[] = Array.from({ length: existing }, (_, index) => new File([], `old-${index}.png`, { type: "image/png" }));
    return {
      images,
      sink: new ComposerImages(() => ({
        getState: () => ({ attachments: images.map(() => ({ type: "image" })) }),
        addAttachment: async (file: File) => { await Promise.resolve(); images.push(file); },
      }) as never),
    };
  }

  it("一次加多张：超出的按顺序跳过并记为问题", async () => {
    const { images, sink } = realisticSink(MAX_IMAGES_PER_MESSAGE - 1);
    const result = await addComposerFiles([
      { kind: "image", src: PNG, name: "1.png" },
      { kind: "image", src: PNG, name: "2.png" },
      { kind: "image", src: PNG, name: "3.png" },
    ], { images: sink, isCurrent: () => true, workspaceRoot: null });
    expect(images).toHaveLength(MAX_IMAGES_PER_MESSAGE);
    expect(result.problems).toEqual([{ name: "2.png", reason: "image-limit" }, { name: "3.png", reason: "image-limit" }]);
  });

  // 潜在缺陷：每张对话里的图片要先 await 取字节，用户连点两张图的「作为图片添加到对话」时两次接纳并发；余量若在取字节
  // 之前读定，两次都看到剩 1 张，草稿里就有了 21 张图，直到发送时才被拒。
  it("连续两次添加并发：合计也不超过上限", async () => {
    const { images, sink } = realisticSink(MAX_IMAGES_PER_MESSAGE - 1);
    const port = { images: sink, isCurrent: () => true, workspaceRoot: null };
    await Promise.all([
      addComposerFiles([{ kind: "image", src: PNG, name: "a.png" }], port),
      addComposerFiles([{ kind: "image", src: PNG, name: "b.png" }], port),
    ]);
    expect(images.length).toBeLessThanOrEqual(MAX_IMAGES_PER_MESSAGE);
  });
});

// 不变量 1：同一个文件经链接、文件浏览器条目、对应文件的图片出现时，「文件那一组」的项与顺序相同；不能添加时置灰写原因而不是消失。
describe("同一对象处处同一组动作", () => {
  const scope = WorkspaceFileScope.of(3, "/repo");
  const labels = (groups: readonly (readonly ObjectMenuEntry[])[]) =>
    groups.map((group) => group.map((entry) => (entry instanceof ObjectSubmenu ? `${entry.label}▸${entry.actions.map((item) => item.label).join("/")}` : entry.label)));
  const find = (groups: readonly (readonly ObjectMenuEntry[])[], id: string) =>
    groups.flat().flatMap((entry) => (entry instanceof ObjectSubmenu ? [entry, ...entry.actions] : [entry])).find((entry) => entry.id === id) as ObjectAction | undefined;
  const sink = (reason: string | null = null) => ({ fileScope: scope, unavailableReason: vi.fn(() => reason), add: vi.fn(async () => undefined) });
  const links = { canOpenInBrowser: false, open: vi.fn(), openWebIn: vi.fn() };
  const link = { kind: "workspace" as const, path: "docs/chart.png", directory: false };

  it("链接、文件条目、对应文件的图片：文件那一组一致（图片只是前面多一组图片动作）", () => {
    const conversation = sink();
    const viaLink = ObjectActions.forTarget({ kind: "link", target: link }, { conversation, links, source: "test" }).groups;
    const viaEntry = ObjectActions.forFileEntry(scope, { path: "docs/chart.png", directory: false }, { conversation, source: "test", openInFileBrowser: () => undefined }).groups;
    const viaImage = ObjectActions.forTarget({ kind: "image", src: "/x", name: "chart.png", file: link }, { conversation, links, source: "test" }).groups;
    expect(labels(viaLink)).toEqual(labels(viaEntry));
    // 图片里文件那一组的添加叫「作为文件添加到对话」（与图片组的「作为图片添加到对话」区分），其余与文件条目一致。
    const [fileAdd, ...fileRest] = labels(viaImage).slice(1);
    const [entryAdd, ...entryRest] = labels(viaEntry);
    expect(fileAdd).toEqual(entryAdd.map(() => "作为文件添加到对话"));
    expect(fileRest).toEqual(entryRest);
  });

  it("没有输入框的界面：文件与图片的「添加到对话」都在、置灰并写原因；点了也不会加", () => {
    // 没有通道就没有当前工作区，工作区路径定位不到（设计如此，见 `ObjectActions.isActionable`）；用工作区外的本机文件。
    const local = { kind: "local-path" as const, path: "/Users/me/notes.md" };
    const fileAdd = find(ObjectActions.forTarget({ kind: "link", target: local }, { conversation: null, links, source: "test" }).groups, "add-to-conversation")!;
    const imageAdd = find(ObjectActions.forTarget({ kind: "image", src: "/x", name: "x.png", file: null }, { conversation: null, links, source: "test" }).groups, "add-image-to-conversation")!;
    for (const action of [fileAdd, imageAdd]) {
      expect(action.disabled).toBe(true);
      expect(action.hint).toBe(NO_CONVERSATION_REASON);
      expect(() => action.run()).not.toThrow();
    }
  });

  it("输入框给出原因时：原因原样写在置灰项下", () => {
    const conversation = sink("这个文件属于另一个工作区");
    const add = find(ObjectActions.forTarget({ kind: "link", target: link }, { conversation, links, source: "test" }).groups, "add-to-conversation")!;
    expect(add.disabled).toBe(true);
    expect(add.hint).toBe("这个文件属于另一个工作区");
    expect(conversation.unavailableReason).toHaveBeenCalledWith(3);
  });

  it("多选添加：一次交出整组胶囊，行号随各自条目保留", () => {
    const conversation = sink();
    const actions = FileEntryActions.of(scope, { path: "a.py", directory: false, locator: { lines: { start: 3, end: 5 } } }, {
      conversation, source: "test",
      selection: [{ path: "a.py", directory: false, locator: { lines: { start: 3, end: 5 } } }, { path: "docs/", directory: true }],
    });
    expect(actions.add.label).toBe("添加到对话（2）");
    actions.add.run();
    expect(conversation.add).toHaveBeenCalledWith(3, [{ kind: "ref", path: "a.py", lines: "3-5" }, { kind: "ref", path: "docs/" }]);
  });

  // 浏览器开发模式（没有桌面宿主）：宿主才有的入口不出现，而不是点了没反应。
  it("没有桌面宿主：不出现复制文件本身、另存为、打开方式里的系统出口、在 Finder 中显示", () => {
    const groups = ObjectActions.forTarget({ kind: "image", src: "/x", name: "x.png", file: link }, { conversation: sink(), links, source: "test" }).groups;
    const ids = groups.flat().flatMap((entry) => (entry instanceof ObjectSubmenu ? [entry.id, ...entry.actions.map((item) => item.id)] : [entry.id]));
    for (const id of ["copy-file", "save-as", "open-externally", "quick-look", "reveal"]) expect(ids).not.toContain(id);
    expect(ids).toContain("copy-image");
    expect(ids).toContain("add-image-to-conversation");
  });
});
