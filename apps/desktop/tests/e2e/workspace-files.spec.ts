import { expect, test, type Page } from "@playwright/test";
import { completedState, readState, seedState } from "./transport-fixtures";
import { API_ORIGIN } from "./e2e-env";
import { dockPanel, openWorkspaceFiles } from "./workspace-files-dock";
import { appKeys } from "./app-keys";

const entry = (path: string, kind = "file") => ({
  path,
  name: path.split("/").at(-1),
  kind,
  symlink: false,
  hint: null,
});
const source = "# preview comment\ndef greet():\n    return '只读文件预览'\n";

async function mockFiles(page: Page) {
  const requests: string[] = [];
  await page.route("**/workspaces/*/files/**", async (route) => {
    const url = new URL(route.request().url());
    requests.push(`${route.request().method()} ${url.pathname}`);
    const operation = url.pathname.split("/").at(-1);
    const path = url.searchParams.get("path") ?? "";
    if (operation === "directory")
      return route.fulfill({
        json: {
          path,
          entries:
            path === ""
              ? [
                  entry("src", "directory"),
                  entry("main.py"),
                  entry("README.md"),
                  entry("photo.png"),
                  entry("document.pdf"),
                ]
              : [entry("src/nested.json")],
          next_cursor: null,
          total: 5,
        },
      });
    if (operation === "info")
      return route.fulfill({
        json: {
          path,
          name: path.split("/").at(-1),
          root_path: "/workspace/demo",
          size: source.length,
          modified_ns: 1_700_000_000_000_000_000,
          version: "v1",
          kind: path.endsWith(".png")
            ? "image"
            : path.endsWith(".pdf")
              ? "pdf"
              : path.endsWith(".md")
                ? "markdown"
                : "text",
          mime: "text/plain",
          encoding: "utf-8",
        },
      });
    if (operation === "text")
      return route.fulfill({
        json: {
          text: path.endsWith(".json")
            ? '{"nested": true}'
            : path.endsWith(".md")
              ? "# Workspace preview\n\n[Python](main.py)"
              : source,
          offset: 0,
          next_offset: null,
          size: source.length,
          version: "v1",
          encoding: "utf-8",
        },
      });
    if (operation === "watch")
      return route.fulfill({
        contentType: "application/x-ndjson",
        body: '{"type":"ready","polling":false}\n',
      });
    if (operation === "find-text")
      return route.fulfill({
        contentType: "application/x-ndjson",
        body:
          JSON.stringify({
            matches: [{ offset: 0, snippet: "def greet():" }],
            complete: true,
          }) + "\n",
      });
    if (operation === "search")
      return route.fulfill({
        contentType: "application/x-ndjson",
        body:
          JSON.stringify({
            entries:
              route.request().postDataJSON().query === "missing"
                ? []
                : [entry("src/nested.json")],
            skipped: 0,
            skipped_reasons: {},
            complete: true,
          }) + "\n",
      });
    if (operation === "resource" && path.endsWith(".png"))
      return route.fulfill({
        contentType: "image/png",
        body: Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=",
          "base64",
        ),
      });
    if (operation === "resource") {
      const objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        "<< /Length 43 >>\nstream\nBT /F1 16 Tf 30 350 Td (PDF preview) Tj ET\nendstream",
      ];
      let pdf = "%PDF-1.4\n";
      const offsets = [0];
      objects.forEach((object, index) => {
        offsets.push(Buffer.byteLength(pdf));
        pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
      });
      const xref = Buffer.byteLength(pdf);
      pdf += `xref\n0 6\n0000000000 65535 f \n${offsets
        .slice(1)
        .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
        .join(
          "",
        )}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
      return route.fulfill({ contentType: "application/pdf", body: pdf });
    }
    return route.fulfill({ status: 404, json: { detail: "not found" } });
  });
  return requests;
}

test.beforeEach(async ({ request }) => {
  await request.post(`${API_ORIGIN}/__test__/reset`);
});

test("目录、只读预览、一次一个文件、路径导航、未展开目录搜索与定位", async ({ page }) => {
  const requests = await mockFiles(page);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/");
  // 行内「+」只在悬停时出现，先悬停工作区行。
  await page.getByRole("treeitem", { name: "demo", exact: true }).hover();
  await page.getByRole("button", { name: "在 demo 中新建会话" }).click();
  const surface = await openWorkspaceFiles(page);
  const dockTabs = dockPanel(page).getByRole("tablist", { name: "右侧面板标签" });
  await expect(dockTabs.getByRole("tab")).toHaveText(["文件"]);
  await expect(surface.getByText("main.py", { exact: true })).toBeVisible();
  await surface.getByRole("treeitem", { name: "main.py", exact: true }).click();
  await expect(surface.locator(".cm-content")).toContainText("只读文件预览");
  await expect(surface.locator(".cm-content")).toHaveAttribute(
    "contenteditable",
    "false",
  );
  // 一次只看一个文件：顶层标签就是它，文件浏览器里没有第二层标签。
  await expect(dockTabs.getByRole("tab")).toHaveText(["main.py"]);
  await expect(surface.getByRole("tab")).toHaveCount(0);
  await surface.getByRole("button", { name: "切换目录面板", exact: true }).click();
  await surface
    .getByRole("textbox", { name: "搜索文件名" })
    .fill("nested");
  await surface.getByRole("textbox", { name: "搜索文件名" }).press("Enter");
  await expect(surface.getByText("搜索完成", { exact: false })).toBeVisible();
  await surface.getByRole("button", { name: /nested.json/ }).click();
  await expect(surface.locator(".cm-content")).toContainText('"nested": true');
  await expect(dockTabs.getByRole("tab")).toHaveText(["nested.json"]);
  // 路径的目录段列出这个目录的内容，点文件即换成看它。
  const path = surface.getByRole("navigation", { name: "文件路径" });
  await expect(path.getByRole("button")).toHaveText(["src", "nested.json"]);
  await path.getByRole("button", { name: "目录 src", exact: true }).click();
  await expect(page.getByRole("menuitem")).toHaveText(["nested.json"]);
  await page.keyboard.press("Escape");
  // 文件名一段是当前文件的对象菜单（与目录树右键同一份），最后一项在目录中定位。
  await path.getByRole("button", { name: "文件路径 src/nested.json", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "添加到对话", exact: true })).toBeVisible();
  await page.getByRole("menuitem", { name: "在目录中定位当前文件", exact: true }).click();
  await expect(
    surface.getByTestId("workspace-file-tree").getByText("nested.json"),
  ).toBeVisible();
  await surface.getByTestId("workspace-file-tree").getByText("main.py", { exact: true }).click();
  await expect(dockTabs.getByRole("tab")).toHaveText(["main.py"]);
  await expect(path.getByRole("button")).toHaveText(["main.py"]);
  expect(errors).toEqual([]);
  expect(requests.filter((value) => /PUT|PATCH|DELETE/.test(value))).toEqual(
    [],
  );
  await page.screenshot({ path: "/private/tmp/cosir-workspace-files.png" });
});

test("Markdown、图片和 PDF.js 离线阅读器", async ({ page }) => {
  await mockFiles(page);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/");
  // 行内「+」只在悬停时出现，先悬停工作区行。
  await page.getByRole("treeitem", { name: "demo", exact: true }).hover();
  await page.getByRole("button", { name: "在 demo 中新建会话" }).click();
  const surface = await openWorkspaceFiles(page);
  await surface.getByText("README.md", { exact: true }).click();
  // Markdown 默认渲染，工具栏只有一个切到源码的开关。
  await expect(
    surface.getByRole("heading", { name: "Workspace preview" }),
  ).toBeVisible();
  await expect(surface.getByRole("button", { name: "查看源码", exact: true })).toBeVisible();
  // 大纲：渲染视图按标题上的源码行号滚动；源码视图选中对应行。
  await expect(surface.locator('[data-source-line="1"]')).toHaveText("Workspace preview");
  await surface.getByRole("button", { name: "大纲", exact: true }).click();
  await page.getByRole("navigation", { name: "文档大纲" }).getByRole("button", { name: "Workspace preview" }).click();
  await surface.getByRole("button", { name: "查看源码", exact: true }).click();
  await surface.getByRole("button", { name: "大纲", exact: true }).click();
  await page.getByRole("navigation", { name: "文档大纲" }).getByRole("button", { name: "Workspace preview" }).click();
  // 大纲跳转只是定位，不算用户选区：「添加到对话」仍是添加整个文件。
  await expect(surface.getByRole("button", { name: "添加到对话", exact: true })).not.toHaveAttribute("data-selection");
  await surface.getByRole("button", { name: "查看预览", exact: true }).click();
  // 铺满：右侧面板占满对话区、主区隐藏，够宽时目录与正文并排；「显示会话」后回到停靠宽度。
  // 铺满与还原不得卸载重挂文件内容：同一个预览节点一直在（重挂会丢阅读状态，宽度观察也会失效）。
  const reading = surface.getByRole("heading", { name: "Workspace preview" });
  await reading.evaluate((node) => node.setAttribute("data-mount-probe", ""));
  await dockPanel(page).getByRole("button", { name: "铺满右侧面板", exact: true }).click();
  await expect(page.getByRole("main")).toBeHidden();
  await expect(surface.getByLabel("搜索文件名")).toBeVisible();
  await expect(reading).toBeVisible();
  await dockPanel(page).getByRole("button", { name: "显示会话", exact: true }).click();
  await expect(page.getByRole("main")).toBeVisible();
  await expect(surface.locator("[data-mount-probe]")).toHaveCount(1);
  await surface.getByRole("button", { name: "切换目录面板", exact: true }).click();
  await surface.getByText("photo.png", { exact: true }).click();
  await expect(surface.getByRole("img", { name: "photo.png" })).toBeVisible();
  await surface.getByRole("button", { name: "切换目录面板", exact: true }).click();
  await surface.getByText("document.pdf", { exact: true }).click();
  await expect(surface.locator(".pdfViewer canvas")).toBeVisible({
    timeout: 20_000,
  });
  await expect(surface.getByText("PDF preview", { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
  await page.screenshot({ path: "/private/tmp/cosir-workspace-pdf.png" });
});

test("阅读优先、每文件偏好随换文件保留、查找与搜索恢复", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await mockFiles(page);
  await page.goto("/");
  // 行内「+」只在悬停时出现，先悬停工作区行。
  await page.getByRole("treeitem", { name: "demo", exact: true }).hover();
  await page.getByRole("button", { name: "在 demo 中新建会话" }).click();
  const surface = await openWorkspaceFiles(page);
  await surface.getByText("README.md", { exact: true }).click();
  await expect(
    surface.getByRole("heading", { name: "Workspace preview" }),
  ).toBeVisible();
  await expect(surface.getByRole("textbox", { name: "搜索文件名" })).toHaveCount(0);
  await surface.getByRole("button", { name: "查看源码", exact: true }).click();
  await surface.getByRole("button", { name: "更多阅读选项", exact: true }).click();
  await page.getByRole("menuitemcheckbox", { name: "自动换行", exact: true }).click();
  await page.keyboard.press("Escape");
  await surface.getByRole("button", { name: "切换目录面板", exact: true }).click();
  await surface.getByRole("treeitem", { name: "main.py", exact: true }).click();
  const code = surface.locator(".cm-editor");
  await expect(code).toBeVisible();
  expect((await code.boundingBox())!.height).toBeGreaterThan(350);
  // 换回 README：每个文件的阅读选择（源码视图、自动换行）都还在。
  const openFromTree = async (name: string) => {
    await surface.getByRole("button", { name: "切换目录面板", exact: true }).click();
    await surface.getByRole("treeitem", { name, exact: true }).click();
  };
  await openFromTree("README.md");
  await expect(surface.getByRole("button", { name: "查看预览", exact: true })).toBeVisible();
  await surface.getByRole("button", { name: "更多阅读选项", exact: true }).click();
  await expect(
    page.getByRole("menuitemcheckbox", { name: "自动换行", exact: true }),
  ).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Escape");
  await openFromTree("main.py");
  await surface.locator(".cm-content").click();
  const findRequests: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/files/find-text")) findRequests.push(request.url());
  });
  await page.keyboard.press((await appKeys(page)).shortcut("findInFile"));
  await expect(surface.getByLabel("在文件中查找")).toBeFocused();
  // 整份加载的小文件就地查找：边输入边高亮，不请求后端，也没有「整个文件查找」入口。
  await surface.getByLabel("在文件中查找").fill("greet");
  await expect(surface.getByText("1/1", { exact: true })).toBeVisible();
  await expect(surface.locator(".cm-findMatch-current")).toHaveText("greet");
  await expect(surface.getByRole("button", { name: "在整个文件中查找", exact: true })).toHaveCount(0);
  expect(findRequests).toEqual([]);
  // 查找下一处的快捷键（登记表 findNext）在阅读器里同样生效；只有一处时回绕停在原处。只读文件没有替换。
  await page.keyboard.press((await appKeys(page)).shortcut("findNext"));
  await expect(surface.getByText("1/1", { exact: true })).toBeVisible();
  await expect(surface.getByRole("button", { name: "切换替换" })).toHaveCount(0);
  await surface.getByRole("button", { name: "关闭搜索", exact: true }).click();
  await expect(surface.locator(".cm-findMatch")).toHaveCount(0);
  await surface.getByRole("button", { name: "切换目录面板", exact: true }).click();
  await surface.getByRole("textbox", { name: "搜索文件名" }).fill("missing");
  await surface.getByRole("textbox", { name: "搜索文件名" }).press("Enter");
  await expect(
    surface.getByText("没有匹配的文件", { exact: true }),
  ).toBeVisible();
  await expect(
    surface.getByRole("button", { name: "停止", exact: true }),
  ).toHaveCount(0);
  await expect(
    surface.getByRole("button", { name: "下一页", exact: true }),
  ).toHaveCount(0);
  await surface
    .getByRole("button", { name: "清空文件名搜索", exact: true })
    .click();
  await expect(
    surface.getByRole("treeitem", { name: "README.md", exact: true }),
  ).toBeVisible();
  await surface.getByRole("button", { name: "切换目录面板", exact: true }).click();
  await page.screenshot({ path: "/private/tmp/cosir-files-reading-fixed.png" });
  await openFromTree("README.md");
  await surface.getByRole("button", { name: "查看预览", exact: true }).click();
  await surface.getByRole("heading", { name: "Workspace preview" }).click();
  await page.keyboard.press((await appKeys(page)).shortcut("findInFile"));
  await expect(surface.getByLabel("在文件中查找")).toBeFocused();
  // 渲染视图就地高亮（CSS Custom Highlight），不再切回源码。
  await surface.getByLabel("在文件中查找").fill("workspace");
  await expect(surface.getByText("1/1", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => CSS.highlights.has("cosir-find-current"))).toBe(true);
  await expect(surface.getByRole("heading", { name: "Workspace preview" })).toBeVisible();
});

for (const theme of ["light", "dark"]) {
  test(`${theme} 代码对比度、宽面板与缩放布局`, async ({ page }) => {
    await page.addInitScript(
      (value) => localStorage.setItem("cosir:theme", JSON.stringify({ state: { preference: value }, version: 0 })),
      theme,
    );
    await mockFiles(page);
    await page.goto("/");
    // 行内「+」只在悬停时出现，先悬停工作区行。
    await page.getByRole("treeitem", { name: "demo", exact: true }).hover();
    await page.getByRole("button", { name: "在 demo 中新建会话" }).click();
    const surface = await openWorkspaceFiles(page);
    await surface
      .getByRole("treeitem", { name: "main.py", exact: true })
      .click();
    await expect(surface.locator(".cm-line span").first()).toBeVisible();
    const colors = await surface
      .locator(".cm-line span")
      .evaluateAll((elements) =>
        elements.map((element) => getComputedStyle(element).color),
      );
    const luminance = (color: string) => {
      const values = color
        .match(/[\d.]+/g)!
        .slice(0, 3)
        .map(Number)
        .map((value) => {
          const v = value / 255;
          return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        });
      return values[0] * 0.2126 + values[1] * 0.7152 + values[2] * 0.0722;
    };
    const background = theme === "dark" ? luminance("rgb(10,10,10)") : 1;
    for (const color of colors) {
      const foreground = luminance(color);
      expect(
        (Math.max(background, foreground) + 0.05) /
          (Math.min(background, foreground) + 0.05),
        color,
      ).toBeGreaterThanOrEqual(4.5);
    }
    // 为主区留足空间后，通过实际可用宽度验证并排阅读断点。
    await page.setViewportSize({ width: 1620, height: 900 });
    const outer = page.getByRole("separator", { name: "调整右侧面板宽度" });
    await outer.focus();
    await outer.press("End");
    await expect(surface.getByRole("textbox", { name: "搜索文件名" })).toBeVisible();
    await expect(surface.locator(".cm-content")).toBeVisible();
    await expect(
      surface.getByRole("separator", { name: "调整文件目录宽度" }),
    ).toBeVisible();
    await page.screenshot({
      path: `/private/tmp/cosir-files-${theme}-wide-fixed.png`,
    });
    // 桌面最小窗口；正文仍可展开，无需通过移动端布局规避。
    await page.setViewportSize({ width: 960, height: 640 });
    await expect(surface.locator(".cm-content")).toBeVisible();
  });
}

test("搜索停止重试、未扫描原因与编码变更重跑查找", async ({ page }) => {
  await mockFiles(page);
  let releaseSearch!: () => void;
  const searchGate = new Promise<void>((resolve) => {
    releaseSearch = resolve;
  });
  let searchCount = 0;
  await page.route("**/files/search", async (route) => {
    searchCount += 1;
    await searchGate;
    await route.fulfill({
      contentType: "application/x-ndjson",
      body:
        JSON.stringify({
          entries: [entry("main.py")],
          complete: true,
          skipped: 1,
          skipped_reasons: { 符号链接指向工作区外部: 1 },
        }) + "\n",
    });
  });
  await page.goto("/");
  // 行内「+」只在悬停时出现，先悬停工作区行。
  await page.getByRole("treeitem", { name: "demo", exact: true }).hover();
  await page.getByRole("button", { name: "在 demo 中新建会话" }).click();
  const surface = await openWorkspaceFiles(page);
  await surface.getByRole("textbox", { name: "搜索文件名" }).fill("main");
  await surface.getByRole("textbox", { name: "搜索文件名" }).press("Enter");
  await expect.poll(() => searchCount).toBeGreaterThan(0);
  await surface.getByRole("button", { name: "停止", exact: true }).click();
  await expect(surface.getByText(/已停止/)).toBeVisible();
  releaseSearch();
  await surface.getByRole("button", { name: "重新搜索", exact: true }).click();
  await expect(surface.getByText(/搜索完成/)).toBeVisible();
  await expect(
    surface.getByRole("button", { name: "停止", exact: true }),
  ).toHaveCount(0);
  await surface.getByText("查看未扫描原因", { exact: true }).click();
  await expect(
    surface.getByText("符号链接指向工作区外部：1 项", { exact: true }),
  ).toBeVisible();
  // 整文件查找只服务分段读取的大文件：把 main.py 伪装成 3MB、只读到第一段。
  const largeSize = 3 * 1024 * 1024;
  await page.route("**/workspaces/*/files/**", async (route) => {
    const url = new URL(route.request().url());
    const operation = url.pathname.split("/").at(-1);
    if (url.searchParams.get("path") !== "main.py") return route.fallback();
    if (operation === "info")
      return route.fulfill({ json: { path: "main.py", name: "main.py", root_path: "/workspace/demo", size: largeSize, modified_ns: 1_700_000_000_000_000_000, version: "v1", kind: "text", mime: "text/plain", encoding: "utf-8" } });
    if (operation === "text")
      return route.fulfill({ json: { text: source, offset: 0, next_offset: source.length, size: largeSize, version: "v1", encoding: "utf-8" } });
    return route.fallback();
  });
  await surface
    .getByRole("button", { name: "main.py main.py", exact: true })
    .click();
  await expect(surface.locator(".cm-content")).toBeVisible();
  let releaseFind!: () => void;
  const findGate = new Promise<void>((resolve) => {
    releaseFind = resolve;
  });
  let findStarted = false;
  let findDelivered = false;
  const findEncodings: string[] = [];
  await page.route("**/files/find-text", async (route) => {
    const encoding = String(route.request().postDataJSON().encoding);
    findEncodings.push(encoding);
    if (encoding === "cp1252") {
      await route.fulfill({
        contentType: "application/x-ndjson",
        body:
          JSON.stringify({
            matches: [{ offset: 0, snippet: "新编码结果" }],
            complete: true,
          }) + "\n",
      });
      return;
    }
    findStarted = true;
    await findGate;
    await route.fulfill({
      contentType: "application/x-ndjson",
      body:
        JSON.stringify({
          matches: [{ offset: 0, snippet: "旧编码迟到结果" }],
          complete: true,
        }) + "\n",
    });
    findDelivered = true;
  });
  await surface
    .getByRole("button", { name: "查找文件内容", exact: true })
    .click();
  // 先就地查当前分段，再按需查整个文件。
  await surface.getByLabel("在文件中查找").fill("greet");
  await expect(surface.getByText("1/1", { exact: true })).toBeVisible();
  await surface.getByRole("button", { name: "在整个文件中查找", exact: true }).click();
  await expect.poll(() => findStarted).toBe(true);
  await surface.getByRole("button", { name: "更多阅读选项", exact: true }).click();
  // 编码平时只说识别结果，展开子菜单才列出可选编码；手动选过之后有「恢复自动」。
  const encodingTrigger = page.getByRole("menuitem", { name: "编码 UTF-8 · 自动识别" });
  await encodingTrigger.hover();
  // 像用户一样先横着移进子菜单、再往下找（斜着划出菜单之外，Radix 会收起子菜单）。
  const cp1252 = page.getByRole("menu").last().getByRole("menuitemradio", { name: "CP1252", exact: true });
  const from = (await encodingTrigger.boundingBox())!;
  const to = (await cp1252.boundingBox())!;
  await page.mouse.move(to.x + to.width / 2, from.y + from.height / 2, { steps: 8 });
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 });
  await cp1252.click();
  await surface.getByRole("button", { name: "更多阅读选项", exact: true }).click();
  await page.getByRole("menuitem", { name: "编码 CP1252 · 手动选择" }).hover();
  await expect(page.getByRole("menuitemradio", { name: "CP1252", exact: true })).toHaveAttribute("aria-checked", "true");
  await expect(page.getByRole("menuitem", { name: "恢复自动", exact: true })).toBeVisible();
  // 子菜单里按 Esc 收起整个菜单。
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  // 换编码后查找按新编码重跑：旧请求被中止，结果来自新编码。
  await expect.poll(() => findEncodings.at(-1)).toBe("cp1252");
  await expect(surface.getByText("新编码结果", { exact: true })).toBeVisible();
  await expect(surface.getByText(/查找完成/)).toBeVisible();
  releaseFind();
  await expect.poll(() => findDelivered).toBe(true);
  await expect(
    surface.getByText("旧编码迟到结果", { exact: true }),
  ).toHaveCount(0);
});

test("阅读工具栏在窄宽度保持单行，菜单与搜索焦点独立", async ({ page }, testInfo) => {
  await mockFiles(page);
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto("/");
  // 行内「+」只在悬停时出现，先悬停工作区行。
  await page.getByRole("treeitem", { name: "demo", exact: true }).hover();
  await page.getByRole("button", { name: "在 demo 中新建会话" }).click();
  const surface = await openWorkspaceFiles(page);
  await surface.getByRole("treeitem", { name: "README.md", exact: true }).click();
  for (const width of [320, 480, 650]) {
    await page.evaluate(async width => {
      const modulePath = "/lib/layout/preferences.ts";
      const { useLayoutPreferences } = await import(modulePath);
      useLayoutPreferences.getState().setDockWidth(width);
    }, width);
    const toolbar = surface.getByLabel("文件阅读工具栏");
    await expect(toolbar).toBeVisible();
    await expect.poll(() => toolbar.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    const bounds = await toolbar.boundingBox();
    expect(bounds!.height).toBeLessThan(46);
    const body = await surface.getByRole("heading", { name: "Workspace preview" }).boundingBox();
    const panel = await dockPanel(page).boundingBox();
    // 头部（56）、文件工具行（40）与阅读工具栏之下就是正文，不再多出一层外框。
    expect(body!.y - panel!.y).toBeLessThan(200);
    await page.screenshot({ path: testInfo.outputPath(`reading-${width}.png`) });
  }
  await surface.getByRole("button", { name: "查找文件内容", exact: true }).click();
  await surface.getByRole("button", { name: "更多阅读选项", exact: true }).click();
  await expect(page.getByRole("menu", { name: "更多阅读选项" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu", { name: "更多阅读选项" })).toBeHidden();
  await expect(surface.getByLabel("在文件中查找")).toBeVisible();
  await surface.getByLabel("在文件中查找").focus();
  await page.keyboard.press("Escape");
  await expect(surface.getByRole("button", { name: "查找文件内容", exact: true })).toBeFocused();
  await surface.getByRole("button", { name: "查看源码", exact: true }).click();
  await surface.getByRole("button", { name: "查找文件内容", exact: true }).click();
  await surface.locator(".cm-content").click();
  await page.keyboard.press("Escape");
  await expect(surface.getByLabel("在文件中查找")).toBeHidden();
  await page.evaluate(async () => {
    const modulePath = "/lib/layout/preferences.ts";
    (await import(modulePath)).useLayoutPreferences.getState().setDockWidth("files", 480);
  });
  await surface.getByRole("button", { name: "切换目录面板", exact: true }).click();
  await expect(surface.getByRole("textbox", { name: "搜索文件名" })).toBeFocused();
});

// 目的：路径的每一段目录都能往里走；潜在缺陷：子目录菜单不读取、长目录没有去处、关掉当前文件后顶层标签不回到「文件」。
test("路径导航：目录段列出内容，子目录逐层展开，长目录交给目录树，关闭文件回到选择页", async ({ page }) => {
  await mockFiles(page);
  const listing: Record<string, { entries: ReturnType<typeof entry>[]; next_cursor?: string; total?: number }> = {
    "": { entries: [entry("apps", "directory"), entry("main.py")] },
    apps: { entries: [entry("apps/desktop", "directory"), entry("apps/a.ts")] },
    "apps/desktop": { entries: [entry("apps/desktop/components", "directory"), entry("apps/desktop/b.ts")], next_cursor: "more", total: 600 },
    "apps/desktop/components": { entries: [entry("apps/desktop/components/c.ts")] },
  };
  await page.route("**/workspaces/*/files/directory**", (route) => {
    const path = new URL(route.request().url()).searchParams.get("path") ?? "";
    const { entries, next_cursor = null, total = entries.length } = listing[path] ?? { entries: [] };
    return route.fulfill({ json: { path, entries, next_cursor, total, hidden_count: 0 } });
  });
  await page.goto("/");
  await page.getByRole("treeitem", { name: "demo", exact: true }).hover();
  await page.getByRole("button", { name: "在 demo 中新建会话" }).click();
  const surface = await openWorkspaceFiles(page);
  const dockTabs = dockPanel(page).getByRole("tablist", { name: "右侧面板标签" });
  await page.evaluate(async () => {
    const modulePath = "/lib/files/file-browser-store.ts";
    (await import(modulePath)).useFileBrowserStore.getState().open("workspace:7", "apps/desktop/components/c.ts");
  });
  const path = surface.getByRole("navigation", { name: "文件路径" });
  await expect(path.getByRole("button")).toHaveText(["apps", "desktop", "components", "c.ts"]);
  await expect(dockTabs.getByRole("tab")).toHaveText(["c.ts"]);

  await path.getByRole("button", { name: "目录 apps", exact: true }).click();
  await expect(page.getByRole("menuitem")).toHaveText(["desktop", "a.ts"]);
  await page.getByRole("menuitem", { name: "desktop" }).hover();
  const submenu = page.getByRole("menu").last();
  await expect(submenu.getByRole("menuitem")).toHaveText(["components", "b.ts", "在目录中查看全部（600）"]);
  await submenu.getByRole("menuitem", { name: "b.ts" }).click();
  await expect(dockTabs.getByRole("tab")).toHaveText(["b.ts"]);
  await expect(path.getByRole("button")).toHaveText(["apps", "desktop", "b.ts"]);

  // 菜单只放第一页，更长的目录交给目录树。
  await path.getByRole("button", { name: "目录 apps/desktop", exact: true }).click();
  await page.getByRole("menuitem", { name: "在目录中查看全部（600）" }).click();
  await expect(surface.getByTestId("workspace-file-tree").getByRole("treeitem", { name: /components$/ }).first()).toBeVisible();

  await page.evaluate(async () => {
    const modulePath = "/lib/files/file-browser-store.ts";
    (await import(modulePath)).useFileBrowserStore.getState().clear("workspace:7");
  });
  await expect(dockTabs.getByRole("tab")).toHaveText(["文件"]);
  await expect(path).toHaveCount(0);
});

test("文件菜单开关不锁定主对话，长消息滚动位置和节点保持稳定", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mockFiles(page);
  await request.post(`${API_ORIGIN}/__test__/seed-tool-trace`);
  const state = await readState(request, 42);
  state.messages[1].parts = Array.from({ length: 45 }, (_, i) => [
    { type: "text" as const, text: `分析第 ${i} 次输出`, status: "completed" as const },
    { type: "text" as const, text: `第 ${i} 次读取终端输出。继续观察命令的执行过程，检查输出和状态是否符合预期。`, status: "completed" as const },
  ]).flat();
  await seedState(request, 42, state);
  await page.goto("/sessions/42");
  await openWorkspaceFiles(page);
  const trigger = page.getByRole("button", { name: "文件浏览器更多选项" });
  const viewport = page.locator(".aui-thread-root > div");
  const row = page.locator('main [data-index="1"]');
  await expect(row).toContainText("第 44 次读取终端输出");
  // 没有最终回复时过程保持展开，这就是本用例要验证的长消息滚动画布。
  await viewport.evaluate((element) => { element.scrollTop = 1200; });
  await expect.poll(() => viewport.evaluate((element) => element.scrollTop)).toBe(1200);
  const originalRow = await row.elementHandle();
  const originalBounds = await viewport.boundingBox();

  for (let cycle = 0; cycle < 3; cycle++) {
    await trigger.click();
    await expect(page.getByRole("menuitem", { name: "管理忽略项" })).toBeVisible();
    // 普通菜单不能把整个文件浏览器变成不可访问、不可点击的模态背景。
    await expect(page.locator("body")).not.toHaveAttribute("data-scroll-locked");
    await expect(page.locator("body")).not.toHaveCSS("pointer-events", "none");
    await expect(page.getByRole("main")).toBeVisible();
    await trigger.click();
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(await viewport.boundingBox()).toEqual(originalBounds);
    expect(await viewport.evaluate((element) => element.scrollTop)).toBe(1200);
    expect(await originalRow!.evaluate((element) => element === document.querySelector('main [data-index="1"]'))).toBe(true);
  }

  await trigger.focus();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("menuitem", { name: "管理忽略项" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await trigger.click();
  await page.getByRole("menuitem", { name: "管理忽略项" }).click();
  await expect(page.getByRole("dialog", { name: "管理忽略项" })).toBeVisible();
  await expect(page.getByRole("main")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("对话正文的文件链接在文件浏览器打开并定位到行，外部链接先确认", async ({ page, request }) => {
  await mockFiles(page);
  await request.post(`${API_ORIGIN}/__test__/seed-tool-trace`);
  const state = await readState(request, 42);
  state.messages[1].parts = [{
    type: "text" as const,
    text: "见 [greet 定义](main.py#L2-L3)，参考 [文档](https://example.com/docs)，危险 [链接](javascript:alert(1))。",
    status: "completed" as const,
  }];
  await seedState(request, 42, state);
  await page.goto("/sessions/42");

  const message = page.locator('main [data-index="1"]');
  await expect(message.getByText("链接", { exact: true })).not.toHaveAttribute("href");
  await message.getByRole("link", { name: "greet 定义" }).click();
  const editor = page.getByRole("textbox", { name: "只读文件 main.py" });
  await expect(editor).toBeVisible();
  // 第 2–3 行被选中：Ctrl/Cmd+L 打开摘录评论框，回车后输入框上方多一条带这个行范围的摘录。
  await expect(page.getByRole("button", { name: "添加到对话", exact: true }).and(page.locator("[data-selection]"))).toBeVisible();
  await editor.focus();
  await page.keyboard.press((await appKeys(page)).shortcut("addToChat"));
  await page.getByLabel("写批注").press("Enter");
  await expect(page.locator('[data-slot="composer-quotes"] [data-quote-bar]')).toContainText("main.py · L2–3");

  await message.getByRole("link", { name: "文档" }).click();
  const dialog = page.getByRole("dialog", { name: "打开外部链接？" });
  await expect(dialog).toContainText("https://example.com/docs");
  await dialog.getByRole("button", { name: "取消" }).click();
  await expect(dialog).toHaveCount(0);
});

test("链接指向不存在的文件：不打开坏页面，提到的文件名改为查找，已打开的文件被删后显示中性状态", async ({ page, request }) => {
  await mockFiles(page);
  // session.ts 与 src/gone.ts 在工作区里不存在；main.py 先能读，之后模拟被删除。
  let mainDeleted = false;
  await page.route("**/workspaces/*/files/info?*", async (route) => {
    const path = new URL(route.request().url()).searchParams.get("path");
    if (path === "session.ts" || path === "src/gone.ts" || (path === "main.py" && mainDeleted))
      return route.fulfill({ status: 404, json: { detail: { code: "FILE_NOT_FOUND", message: "文件不存在" } } });
    return route.fallback();
  });
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: 42 } });
  await seedState(request, 42, completedState(1, {
    id: "user-files",
    parts: [{ type: "text", text: "查看相关文件", status: "completed" }],
  }, [{
    type: "text",
    text: "会话核心在 `session.ts`，入口见 [main](main.py)，旧文件 [gone](src/gone.ts)。",
    status: "completed",
    finalReply: true,
  }]));
  await page.goto("/sessions/42");
  const message = page.locator('main [data-index="1"]');
  const surface = page.getByTestId("workspace-files-surface");

  // 裸文件名只提供显式查找入口，不探测根目录。
  await message.locator('[data-slot="workspace-file-mention"]').hover();
  await message.getByRole("button", { name: "查找文件 session.ts" }).click();
  await expect(surface.getByRole("textbox", { name: "搜索文件名" })).toHaveValue("session.ts");
  await expect(surface.getByRole("navigation", { name: "文件路径" })).toHaveCount(0);

  // 明确的地址不存在：提示并提供查找，不打开。
  await message.getByRole("link", { name: "gone" }).click();
  await expect(page.getByText("工作区里没有 src/gone.ts")).toBeVisible();
  await expect(surface.getByRole("navigation", { name: "文件路径" })).toHaveCount(0);

  // 已打开的文件被删除：中性的「文件不存在」，提供查找与关闭，不提供「重新读取」。
  await message.getByRole("link", { name: "main" }).click();
  await expect(surface.getByRole("button", { name: "文件路径 main.py", exact: true })).toBeVisible();
  mainDeleted = true;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(surface.getByText("文件不存在", { exact: true })).toBeVisible();
  await expect(surface.getByRole("button", { name: "查找同名文件" })).toBeVisible();
  await expect(surface.getByRole("button", { name: "重新读取" })).toHaveCount(0);
  await surface.getByRole("button", { name: "关闭文件" }).click();
  await expect(surface.getByRole("navigation", { name: "文件路径" })).toHaveCount(0);
});

// 目的：工作区外的路径在与「文件」同一种浏览器里看：左树右读，同一根下的路径复用标签，根能往上换；用户能看自己的应用数据；
// 工作区里指向外面的链接直接读目标。
// 潜在缺陷：工作区外链接或末尾带 `/` 的目录仍是纯文本；同一文件夹里的文件开出多个标签；不存在的路径开出坏标签。
test("本机路径：与「文件」同一种左树右读，同根复用标签、根可往上换，应用数据照常可看", async ({ page, request }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await mockFiles(page);
  const directories: Record<string, string[]> = {
    "/tmp": ["outside"],
    "/tmp/outside": ["sub", "notes.md"],
    "/tmp/outside/sub": ["deep.md"],
    "/home/u/.cosir": [".env"],
  };
  const localInfo = (path: string) => ({
    path, name: path.split("/").at(-1), size: 20, modified_ns: 1_700_000_000_000_000_000, version: "l1",
    kind: "text", mime: "text/plain", encoding: "utf-8", width: null, height: null, system_preview: false,
  });
  const entry = (path: string) => ({
    path, name: path.split("/").at(-1), kind: path in directories ? "directory" : "file", symlink: false, hint: null,
  });
  await page.route("**/local-files/**", async (route) => {
    const url = new URL(route.request().url());
    const operation = url.pathname.split("/").at(-1);
    const path = url.searchParams.get("path") ?? "";
    if (operation === "entry") {
      if (path.endsWith("gone.md")) return route.fulfill({ status: 404, json: { detail: { code: "FILE_NOT_FOUND", message: "文件不存在" } } });
      return route.fulfill({ json: entry(path) });
    }
    if (operation === "directory") {
      const entries = (directories[path] ?? []).map((name) => entry(`${path}/${name}`));
      return route.fulfill({ json: { path, entries, total: entries.length, hidden_count: 0, next_cursor: null } });
    }
    if (operation === "info") return route.fulfill({ json: localInfo(path) });
    if (operation === "text") return route.fulfill({ json: { text: `本机文件 ${path}`, offset: 0, next_offset: null, size: 20, version: "l1", encoding: "utf-8" } });
    if (operation === "watch") return route.fulfill({ contentType: "application/x-ndjson", body: '{"type":"ready"}\n' });
    return route.fallback();
  });
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: 42 } });
  await seedState(request, 42, completedState(1, {
    id: "user-local",
    parts: [{ type: "text", text: "看看这些文件", status: "completed" }],
  }, [{
    type: "text",
    text: "笔记在 [notes](/tmp/outside/notes.md)，同一个 [又一次](/tmp/outside/./notes.md)，目录 [文件夹](/tmp/outside/sub/)，"
      + "密钥 [env](/home/u/.cosir/.env)，[没了](/tmp/gone.md)，工作区里的 [main](main.py)。",
    status: "completed",
    finalReply: true,
  }]));
  await page.goto("/sessions/42");
  const message = page.locator('main [data-index="1"]');
  const dock = dockPanel(page);
  const tabs = dock.getByRole("tablist", { name: "右侧面板标签" });
  const surface = dock.getByTestId("local-folder-surface").locator("visible=true");
  const tree = surface.getByRole("tree", { name: "本机文件目录" });

  // 文件以所在文件夹为根；面板窄时树与阅读轮流占满（同「文件」），目录开关在两者间切换。
  const toggle = () => surface.getByRole("button", { name: "切换目录面板" }).click();
  await message.getByRole("link", { name: "notes" }).click();
  await expect(tabs.getByRole("tab", { name: "notes.md" })).toHaveAttribute("aria-selected", "true");
  await expect(surface.getByText("本机文件 /tmp/outside/notes.md")).toBeVisible();
  await toggle();
  await expect(tree.getByRole("treeitem")).toHaveText(["outside", "sub", "notes.md"]);
  // 换种写法、同一根下的文件夹都复用这个标签；文件夹在树里展开，点树里的文件就在这里看。
  await message.getByRole("link", { name: "又一次" }).click();
  await message.getByRole("link", { name: "文件夹" }).click();
  await expect(tabs.getByRole("tab")).toHaveCount(1);
  await tree.getByRole("treeitem", { name: "deep.md" }).click();
  await expect(surface.getByText("本机文件 /tmp/outside/sub/deep.md")).toBeVisible();
  await expect(tabs.getByRole("tab")).toHaveText(["deep.md"]);

  // 根往上换：当前文件与展开项不变。
  await toggle();
  await surface.getByRole("button", { name: "在上级文件夹中浏览" }).click();
  await expect(page.getByRole("menuitem")).toHaveText(["tmp", "/"]);
  await page.getByRole("menuitem", { name: "tmp" }).click();
  await expect(tree.getByRole("treeitem")).toHaveText(["tmp", "outside", "sub", "deep.md", "notes.md"]);
  await toggle();
  await expect(surface.getByText("本机文件 /tmp/outside/sub/deep.md")).toBeVisible();

  // 应用自己的数据只挡 Agent，用户照常能看；不在已有根下就另开标签。
  await message.getByRole("link", { name: "env" }).click();
  await expect(tabs.getByRole("tab", { name: ".env" })).toHaveAttribute("aria-selected", "true");
  await expect(dock.getByText("本机文件 /home/u/.cosir/.env")).toBeVisible();
  await expect(tabs.getByRole("tab")).toHaveCount(2);

  // 不存在的路径只提示，不开标签。
  await message.getByRole("link", { name: "没了" }).click();
  await expect(page.getByText("本机没有 /tmp/gone.md")).toBeVisible();
  await expect(tabs.getByRole("tab")).toHaveCount(2);

  // 工作区里的文件（链接也一样：后端跟随链接读目标）进「文件」标签，直接显示内容。
  await message.getByRole("link", { name: "main" }).click();
  await expect(tabs.getByRole("tab", { name: "main.py" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("workspace-files-surface").locator(".cm-content")).toContainText("只读文件预览");
});

// 目的：本机文件夹标签与「文件」一样能按文件名搜索、忽略条目和管理忽略项；隐藏规则系统级、按绝对路径。
// 潜在缺陷：本机搜索打到工作区接口或不带树根（搜到根外、后端 422）；忽略把来源路径原样写进规则；对话框把本机规则写成相对路径。
test("本机文件夹标签：按文件名搜索只在树根下，忽略写绝对路径，管理忽略项可恢复", async ({ page, request }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await mockFiles(page);
  const directories: Record<string, string[]> = { "/tmp/outside": ["sub", "notes.md"], "/tmp/outside/sub": ["deep.md"] };
  const files = ["/tmp/outside/notes.md", "/tmp/outside/sub/deep.md", "/tmp/elsewhere/deep.md"];
  // 隐藏规则的事实在内存测试服务（与后端同一契约）；本机接口桩按它过滤，模拟后端按绝对路径过滤目录与搜索。
  const ignored = async () => {
    const settings = await (await request.get(`${API_ORIGIN}/file-browser/visibility`)).json() as { ignored_paths: string[] };
    return (path: string) => settings.ignored_paths.some((rule) => path === rule || path.startsWith(`${rule}/`));
  };
  const entry = (path: string) => ({
    path, name: path.split("/").at(-1), kind: path in directories ? "directory" : "file", symlink: false, hint: null,
  });
  const searches: Record<string, unknown>[] = [];
  await page.route("**/local-files/**", async (route) => {
    const url = new URL(route.request().url());
    const operation = url.pathname.split("/").at(-1);
    const path = url.searchParams.get("path") ?? "";
    if (operation === "entry") return route.fulfill({ json: entry(path) });
    if (operation === "directory") {
      const hidden = await ignored();
      const all = (directories[path] ?? []).map((name) => entry(`${path}/${name}`));
      const entries = all.filter((item) => !hidden(item.path));
      return route.fulfill({ json: { path, entries, total: entries.length, hidden_count: all.length - entries.length, next_cursor: null } });
    }
    if (operation === "search") {
      const body = route.request().postDataJSON() as { query: string; root: string };
      searches.push(body);
      const hidden = await ignored();
      const entries = files.filter((file) => file.startsWith(`${body.root}/`) && file.includes(body.query) && !hidden(file)).map(entry);
      return route.fulfill({
        contentType: "application/x-ndjson",
        body: `${JSON.stringify({ entries, skipped: 0, skipped_reasons: {}, complete: true })}\n`,
      });
    }
    if (operation === "info")
      return route.fulfill({ json: { path, name: path.split("/").at(-1), size: 20, modified_ns: 1, version: "l1", kind: "text", mime: "text/plain", encoding: "utf-8", width: null, height: null, system_preview: false } });
    if (operation === "text") return route.fulfill({ json: { text: `本机文件 ${path}`, offset: 0, next_offset: null, size: 20, version: "l1", encoding: "utf-8" } });
    if (operation === "watch") return; // 一直开着的监听连接
    return route.fallback();
  });
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: 42 } });
  await seedState(request, 42, completedState(1, {
    id: "user-local-search",
    parts: [{ type: "text", text: "看看笔记", status: "completed" }],
  }, [{ type: "text", text: "笔记在 [notes](/tmp/outside/notes.md)。", status: "completed", finalReply: true }]));
  await page.goto("/sessions/42");
  await page.locator('main [data-index="1"]').getByRole("link", { name: "notes" }).click();
  const surface = dockPanel(page).getByTestId("local-folder-surface").locator("visible=true");
  await expect(surface.getByText("本机文件 /tmp/outside/notes.md")).toBeVisible();
  await surface.getByRole("button", { name: "切换目录面板" }).click();

  // 搜索只在树根之下：根外的同名文件不出现，结果第二行是绝对路径。
  const search = surface.getByRole("textbox", { name: "搜索文件名" });
  await search.fill("deep");
  await search.press("Enter");
  const result = surface.getByRole("button", { name: "deep.md /tmp/outside/sub/deep.md", exact: true });
  await expect(result).toBeVisible();
  await expect(surface.getByRole("button", { name: /\/tmp\/elsewhere/ })).toHaveCount(0);
  expect(searches.at(-1)).toEqual({ query: "deep", include_directories: false, root: "/tmp/outside", offset: 0 });

  // 从结果里忽略：规则记绝对路径，搜索随规则版本重来、结果消失，焦点回到搜索框。
  await result.click({ button: "right" });
  await page.getByRole("menuitem", { name: "忽略此文件" }).click();
  await expect(surface.getByText("没有匹配的文件", { exact: true })).toBeVisible();
  await expect(search).toBeFocused();
  await surface.getByRole("button", { name: "管理忽略项" }).click();
  const dialog = page.getByRole("dialog", { name: "管理忽略项" });
  await expect(dialog.getByText("/tmp/outside/sub/deep.md", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "恢复显示 /tmp/outside/sub/deep.md", exact: true }).click();
  await expect(dialog.getByText("还没有忽略任何文件或目录")).toBeVisible();
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(result).toBeVisible();

  // 目录树右键忽略同样写绝对路径；撤销即恢复。
  await surface.getByRole("button", { name: "清空文件名搜索" }).click();
  const tree = surface.getByRole("tree", { name: "本机文件目录" });
  await tree.getByText("sub", { exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "忽略此目录" }).click();
  await expect(tree.getByText("sub", { exact: true })).toHaveCount(0);
  const settings = await (await request.get(`${API_ORIGIN}/file-browser/visibility`)).json() as { ignored_paths: string[] };
  expect(settings.ignored_paths).toEqual(["/tmp/outside/sub"]);
  // 先前从搜索结果忽略的提示可能还在，撤销最新一条。
  await page.getByRole("button", { name: "撤销", exact: true }).last().click();
  await expect(tree.getByText("sub", { exact: true })).toBeVisible();
});

// 目的：Markdown 的阅读位置按行记录，渲染与源码两个视图共用，渲染视图在内容异步变高时守住同一段；
// 潜在缺陷：按像素恢复，图片或 Mermaid 图加载后上面被撑高，回来时落在别的段落；切视图落到不相干的地方。
test("Markdown 渲染与源码共用阅读位置，内容异步变高后仍停在同一段", async ({ page }) => {
  await mockFiles(page);
  const long = Array.from({ length: 120 }, (_, index) => `第 ${index + 1} 段：阅读位置回归。`).join("\n\n");
  await page.route("**/workspaces/*/files/text?*", async (route) => {
    if (new URL(route.request().url()).searchParams.get("path") !== "README.md") return route.fallback();
    return route.fulfill({ json: { text: long, offset: 0, next_offset: null, size: long.length, version: "v1", encoding: "utf-8" } });
  });
  await page.goto("/");
  await page.getByRole("treeitem", { name: "demo", exact: true }).hover();
  await page.getByRole("button", { name: "在 demo 中新建会话" }).click();
  const surface = await openWorkspaceFiles(page);
  await surface.getByRole("treeitem", { name: "README.md", exact: true }).click();
  const markdown = surface.locator(".aui-md");
  await expect(markdown).toContainText("第 120 段");
  const host = surface.locator('[data-slot="markdown-preview"]');
  // 渲染视图顶部的那一段（第一个底边在视口顶部之下的段落）。
  const renderedTop = () => host.evaluate((element) => {
    const top = element.getBoundingClientRect().top;
    return [...element.querySelectorAll("p")].find((p) => p.getBoundingClientRect().bottom > top + 1)?.textContent ?? "";
  });
  const sourceTop = () => surface.locator(".cm-scroller").evaluate((element) => {
    const top = element.getBoundingClientRect().top;
    return [...element.querySelectorAll(".cm-line")].find((line) => line.textContent && line.getBoundingClientRect().bottom > top + 1)?.textContent ?? "";
  });
  await host.evaluate((element) => {
    const target = [...element.querySelectorAll("p")].find((p) => p.textContent?.startsWith("第 60 段"))!;
    element.scrollTop += target.getBoundingClientRect().top - element.getBoundingClientRect().top;
  });
  await expect.poll(renderedTop).toContain("第 60 段");

  await surface.getByRole("button", { name: "查看源码", exact: true }).click();
  await expect.poll(sourceTop).toContain("第 60 段");
  await surface.getByRole("button", { name: "查看预览", exact: true }).click();
  await expect.poll(renderedTop).toContain("第 60 段");

  // 模拟上方的图片异步加载完成、把内容撑高：用户还没动过，就仍停在同一段。
  await markdown.evaluate((element) => {
    const filler = document.createElement("div");
    filler.style.height = "800px";
    element.firstElementChild!.before(filler);
  });
  await expect.poll(renderedTop).toContain("第 60 段");
});

// 目的：工作区信息晚于对话第一帧到达时，已渲染消息里的链接在工作区就绪后变成可点，点击按最新的工作区打开；
// 潜在缺陷：链接组件靠换实例传递打开器，Streamdown 最外层缓存不看 components，链接永远停在纯文本。
test("工作区晚于第一帧到达：消息里的链接就绪后可点并在文件浏览器打开", async ({ page, request }) => {
  await mockFiles(page);
  await page.route(/\/workspaces$/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.fallback();
  });
  await request.post(`${API_ORIGIN}/__test__/seed-tool-trace`);
  const state = await readState(request, 42);
  state.messages[1].parts = [{ type: "text" as const, text: "入口见 [main](main.py)，核心在 `main.py`。", status: "completed" as const }];
  await seedState(request, 42, state);
  await page.goto("/sessions/42");
  const message = page.locator('main [data-index="1"]');
  await expect(message).toContainText("入口见");
  const link = message.getByRole("link", { name: "main" });
  await expect(link).toBeVisible();
  await link.click();
  const surface = page.getByTestId("workspace-files-surface");
  await expect(surface.getByRole("button", { name: "文件路径 main.py", exact: true })).toBeVisible();
});

// 目的：文件阅读器的颜色来自与代码块同一个着色服务（Shiki），深色只靠 CSS 切换；大文件分段着色、不卡界面。
// 潜在缺陷：编辑器另有一套配色；大文件一次着色几秒卡死主线程；滚到末尾颜色永远不出现。
test("源码按 Shiki 着色，深色切换；万行文件分段着色不卡界面", async ({ page }) => {
  await mockFiles(page);
  const unit = Array.from({ length: 40 }, (_, index) => `export function step${index}(value: number): string {\n  const label = "第 ${index} 步";\n  return \`\${label}:\${value * ${index}}\`; // note\n}\n`).join("\n");
  const big = Array.from({ length: 50 }, () => unit).join("\n");
  await page.route("**/workspaces/*/files/text?*", async (route) => {
    if (new URL(route.request().url()).searchParams.get("path") !== "main.py") return route.fallback();
    return route.fulfill({ json: { text: big, offset: 0, next_offset: null, size: big.length, version: "v1", encoding: "utf-8" } });
  });
  await page.route("**/workspaces/*/files/info?*", async (route) => {
    if (new URL(route.request().url()).searchParams.get("path") !== "main.py") return route.fallback();
    // 路径不变（文本请求按它取），名字换成 .ts：语言按文件名认。
    return route.fulfill({ json: { path: "main.py", name: "main.ts", root_path: "/workspace/demo", size: big.length, modified_ns: 1, version: "v1", kind: "text", mime: "text/plain", encoding: "utf-8" } });
  });
  // 主线程卡顿探针：每 10ms 一跳，记下两跳之间最长的间隔（无头浏览器不上报 longtask，这里直接量）。
  await page.addInitScript(() => {
    const probe = { last: performance.now(), worst: 0 };
    (window as unknown as { jank: typeof probe }).jank = probe;
    setInterval(() => {
      const now = performance.now();
      probe.worst = Math.max(probe.worst, now - probe.last);
      probe.last = now;
    }, 10);
  });
  await page.goto("/");
  await page.getByRole("treeitem", { name: "demo", exact: true }).hover();
  await page.getByRole("button", { name: "在 demo 中新建会话" }).click();
  const surface = await openWorkspaceFiles(page);
  await surface.getByRole("treeitem", { name: "main.py", exact: true }).click();
  const keyword = surface.locator(".cm-content .shiki-token").filter({ hasText: /^export$/ }).first();
  await expect(keyword).toBeVisible();
  const light = await keyword.evaluate((element) => getComputedStyle(element).color);
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await expect.poll(() => keyword.evaluate((element) => getComputedStyle(element).color)).not.toBe(light);

  // 滚到末尾：之前的段在后台陆续算完，可视区里最后一个函数的颜色最终出现；期间没有长时间卡住主线程的任务。
  // 只认可视区里的那一行：光标所在的第 1 行始终渲染、也带着颜色，不能拿它当「末尾着色了」。
  await page.evaluate(() => { const probe = (window as unknown as { jank: { last: number; worst: number } }).jank; probe.worst = 0; probe.last = performance.now(); });
  await surface.locator(".cm-scroller").evaluate((element) => { element.scrollTop = element.scrollHeight; });
  const lastFunction = surface.locator(".cm-line").filter({ hasText: "export function step39" }).last();
  await expect(lastFunction).toBeInViewport();
  await expect(lastFunction.locator(".shiki-token").filter({ hasText: /^export$/ })).toBeVisible({ timeout: 15_000 });
  const longest = await page.evaluate(() => (window as unknown as { jank: { worst: number } }).jank.worst);
  expect(longest).toBeLessThan(200);
});
