import { expect, test } from "@playwright/test";
import { API_ORIGIN } from "./e2e-env";

const GRANTS_URL = `${API_ORIGIN}/configuration/terminal-sandbox-grants`;

test.beforeEach(async ({ request }) => {
  await request.post(`${API_ORIGIN}/__test__/reset`);
});

test("终端沙箱放行：列表按行编辑，只提交改过的字段", async ({ page }) => {
  let grants = { mach_services: [] as string[], unix_sockets: ["${SSH_AUTH_SOCK}"], localhost: false, apple_events: false };
  const patches: unknown[] = [];
  await page.route(GRANTS_URL, async (route) => {
    if (route.request().method() === "PATCH") {
      const body = route.request().postDataJSON() as Partial<typeof grants>;
      patches.push(body);
      grants = { ...grants, ...body };
    }
    await route.fulfill({ json: grants });
  });

  await page.goto("/configuration/terminal-sandbox");
  await expect(page.getByRole("heading", { name: "终端沙箱" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "系统配置分类" }).getByRole("link", { name: "终端沙箱" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Unix socket" })).toHaveValue("${SSH_AUTH_SOCK}");

  // 风险只在放行生效时出现：开关关着、没填 docker.sock 时不提醒。
  await expect(page.getByText(/交出隔离|不鉴权|整台机器/)).toHaveCount(0);
  await page.getByRole("switch", { name: "Apple Events 与打开 App" }).click();
  await expect(page.getByText(/等于交出隔离/)).toBeVisible();
  await page.getByRole("switch", { name: "Apple Events 与打开 App" }).click();
  await page.getByRole("textbox", { name: "Unix socket" }).fill("${SSH_AUTH_SOCK}\n/var/run/docker.sock");
  await expect(page.getByText("docker 的 socket 等于整台机器的权限。")).toBeVisible();
  await page.getByRole("textbox", { name: "Unix socket" }).fill("${SSH_AUTH_SOCK}");
  await expect(page.getByText(/整台机器/)).toHaveCount(0);

  const save = page.getByRole("button", { name: "保存放行" });
  await expect(save).toBeDisabled();
  await page.getByRole("textbox", { name: "Mach 服务" }).fill("com.citrolabs.*\n\n  com.apple.pasteboard.1  ");
  await page.getByRole("switch", { name: "本机网络（localhost）" }).click();
  await save.click();

  // 空行与首尾空白去掉；没碰过的 socket 列表与 Apple Events 不提交，留给后端按最新文件保留。
  await expect.poll(() => patches).toEqual([{ mach_services: ["com.citrolabs.*", "com.apple.pasteboard.1"], localhost: true }]);
  await expect(save).toBeDisabled();
  await expect(page.getByRole("switch", { name: "本机网络（localhost）" })).toHaveAttribute("aria-checked", "true");
});

test("终端沙箱放行：本机沙箱不能按目标放行时（Linux、Windows）不显示这一项，直接打开只给说明", async ({ page }) => {
  await page.route(`${API_ORIGIN}/terminal/sandbox`, (route) => route.fulfill({
    json: { status: "supported", reason: "", grants_enforceable: false },
  }));
  await page.goto("/configuration/appearance");
  await expect(page.getByRole("link", { name: "外观" })).toBeVisible();
  await expect(page.getByRole("link", { name: "终端沙箱" })).toHaveCount(0);

  await page.goto("/configuration/terminal-sandbox");
  await expect(page.getByText("这台电脑上没有可配置的终端沙箱放行。")).toBeVisible();
  await expect(page.getByRole("button", { name: "保存放行" })).toHaveCount(0);
});

test("终端沙箱放行：这次没探出沙箱结论时标签照常在、可以编辑，说明原因并能重新检查", async ({ page }) => {
  // 后端探测超时时的原样返回：没结论不等于这台电脑没有放行，标签与编辑器都不能消失。
  let answers = 0;
  await page.route(`${API_ORIGIN}/terminal/sandbox`, (route) => {
    answers += 1;
    return route.fulfill({
      json: answers === 1
        ? { status: "inconclusive", reason: "Command 'w' timed out after 15 seconds", grants_enforceable: true }
        : { status: "supported", reason: "", grants_enforceable: true },
    });
  });
  await page.route(`${API_ORIGIN}/configuration/terminal-sandbox-grants`, (route) => route.fulfill({
    json: { mach_services: [], unix_sockets: [], localhost: false, apple_events: false },
  }));
  await page.goto("/configuration/terminal-sandbox");
  await expect(page.getByRole("link", { name: "终端沙箱" })).toBeVisible();
  await expect(page.getByText("暂时无法确认本机终端沙箱")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Mach 服务" })).toBeEditable();

  await page.getByRole("button", { name: "重新检查" }).click();
  await expect(page.getByText("暂时无法确认本机终端沙箱")).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Mach 服务" })).toBeEditable();
});
