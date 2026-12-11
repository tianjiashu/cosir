import path from "node:path";

import { expect, test, type Page } from "@playwright/test";

import { appKeys } from "./app-keys";
import { API_ORIGIN } from "./e2e-env";
import { installFakeDesktopHost } from "./fake-desktop-host";
import { completedState, seedState } from "./transport-fixtures";

/**
 * 弹层的入场、退场动画各播一次，退场期间内容不变。
 *
 * 潜在缺陷：
 * - 右键菜单把自己的开关状态写到它包住的弹层上，弹层当成自己的开关：打开时播退场、右键时重播入场，看上去闪一下；
 * - 关闭动作顺手清空或复位内容，弹层还在淡出，用户看到内容先消失或跳变。
 */
const SESSION_ID = 42;
const CHART = path.join(__dirname, "fixtures/deliverables/chart.png");

type Recording = { animations: string[]; contents: string[] };

/** 做 `act` 并等 `settled`，期间逐帧记下弹层（`[role=dialog]`）根元素自己开始的动画与内容（文字、图片张数）出现过的样子。 */
async function record(page: Page, act: () => Promise<void>, settled: () => Promise<void>): Promise<Recording> {
  const recorder = await page.evaluateHandle(() => {
    const recording = { animations: [] as string[], contents: [] as string[] };
    const onStart = (event: AnimationEvent) => {
      if (event.target instanceof Element && event.target.matches("[role=dialog]")) recording.animations.push(event.animationName);
    };
    document.addEventListener("animationstart", onStart, true);
    let frame = 0;
    const sample = () => {
      const dialog = document.querySelector<HTMLElement>("[role=dialog]");
      if (dialog) {
        const content = `${dialog.querySelectorAll("img").length} 张图｜${dialog.innerText}`;
        if (recording.contents.at(-1) !== content) recording.contents.push(content);
      }
      frame = requestAnimationFrame(sample);
    };
    sample();
    return {
      stop: () => {
        cancelAnimationFrame(frame);
        document.removeEventListener("animationstart", onStart, true);
        return recording;
      },
    };
  });
  await act();
  await settled();
  return recorder.evaluate((value) => value.stop());
}

const dialog = (page: Page) => page.getByRole("dialog");

/** 弹层动画播完且没有新的开始：动画由样式触发，状态变化后的下一帧就会出现，隔两帧再看仍没有即为静止。 */
async function dialogStill(page: Page) {
  await expect.poll(() => dialog(page).evaluate(async (element) => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return element.getAnimations().length;
  })).toBe(0);
}

async function openSession(page: Page) {
  await installFakeDesktopHost(page);
  await page.route("**/attachments/*/content", (route) => route.fulfill({ path: CHART, contentType: "image/png" }));
  await seedState(page.request, SESSION_ID, completedState(
    1,
    { id: "u-1", parts: [{ type: "image", image: `cosir-attachment://${"0".repeat(64)}` }, { type: "text", text: "翻译一下", status: "completed" }] },
    [{ type: "text", text: "好。", status: "completed", finalReply: true }],
  ));
  await page.goto(`/sessions/${SESSION_ID}`);
}

test.beforeEach(async ({ request }) => {
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: SESSION_ID, title: "弹层动画" } });
});

test("灯箱：打开只入场一次，右键与关菜单不重播，关闭时图片与工具栏一起淡出", async ({ page }) => {
  await openSession(page);
  const still = () => dialogStill(page);

  const opened = await record(page, () => page.getByRole("button", { name: "预览图片 图片 1" }).click(), still);
  expect(opened.animations).toEqual(["enter"]);

  const menuOpened = await record(page, () => dialog(page).getByRole("img", { name: "图片 1" }).click({ button: "right" }), async () => {
    await expect(page.getByRole("menu")).toBeVisible();
    await still();
  });
  expect(menuOpened.animations).toEqual([]);
  // 菜单的开关属于菜单，不写到它包住的内容面上。
  await expect(dialog(page)).not.toHaveAttribute("data-state");

  const menuClosed = await record(page, () => page.keyboard.press("Escape"), async () => {
    await expect(page.getByRole("menu")).toBeHidden();
    await still();
  });
  expect(menuClosed.animations).toEqual([]);

  const closed = await record(page, () => page.keyboard.press("Escape"), () => expect(dialog(page)).toHaveCount(0));
  expect(closed.animations).toEqual(["exit"]);
  expect(closed.contents).toHaveLength(1);
  expect(closed.contents[0]).toContain("1 张图");
});

test("「+」菜单：在二级页关闭时淡出的仍是二级页，再打开回到第一层", async ({ page }) => {
  await openSession(page);
  const add = page.getByRole("button", { name: "添加", exact: true });
  await add.click();
  await page.getByRole("option", { name: /^常用提示词/ }).click();
  await expect(page.getByRole("button", { name: "管理", exact: true })).toBeVisible();
  await dialogStill(page);

  const closed = await record(page, () => page.keyboard.press("Escape"), () => expect(dialog(page)).toHaveCount(0));
  expect(closed.animations).toEqual(["exit"]);
  expect(closed.contents).toHaveLength(1);

  await add.click();
  await expect(page.getByRole("option", { name: /^文件夹/ })).toBeVisible();
});

test("命令面板：带着搜索词关闭时淡出的仍是搜索结果，再打开是空的", async ({ page }) => {
  await openSession(page);
  await expect(page.getByText("好。")).toBeVisible();
  const openPalette = (await appKeys(page)).shortcut("commandPalette");
  await page.keyboard.press(openPalette);
  const search = page.getByPlaceholder("搜索会话、操作与配置…");
  await search.fill("没有这样的会话");
  await expect(dialog(page)).toContainText("没有匹配的结果");
  await dialogStill(page);

  const closed = await record(page, () => page.keyboard.press("Escape"), () => expect(dialog(page)).toHaveCount(0));
  expect(closed.animations).toEqual(["exit"]);
  expect(closed.contents).toHaveLength(1);

  await page.keyboard.press(openPalette);
  await expect(search).toHaveValue("");
});
