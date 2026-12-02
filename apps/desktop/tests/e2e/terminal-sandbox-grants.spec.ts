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
    await route.fulfill({ json: { grants, enforceable: true } });
  });

  await page.goto("/configuration/terminal-sandbox");
  await expect(page.getByRole("heading", { name: "终端沙箱" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Unix socket" })).toHaveValue("${SSH_AUTH_SOCK}");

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

test("终端沙箱放行：本机落实不了时提示保存后不生效", async ({ page }) => {
  await page.route(GRANTS_URL, (route) => route.fulfill({
    json: { grants: { mach_services: [], unix_sockets: [], localhost: false, apple_events: false }, enforceable: false },
  }));
  await page.goto("/configuration/terminal-sandbox");
  await expect(page.getByText(/目前只支持 macOS/)).toBeVisible();
});
