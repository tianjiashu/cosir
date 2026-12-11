import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { expect, test } from "@playwright/test";

import { backendBaseUrl, desktopFetch, launchDesktop, unstartedSession, waitForAppShell } from "./desktop-app";

const PNG = fs.readFileSync(path.join(__dirname, "../e2e/fixtures/deliverables/chart.png"));

async function listen(handler: http.RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); },
  };
}

/**
 * 回复里的本机网页图片（开发服务的截图等）看得见就读得到：复制、另存、添加到对话。只有真实宿主能验证——页面来源是
 * `app://cosir`，放行由宿主的网络策略给出。图片服务不给任何跨源许可，与多数开发服务一致。
 * 系统存储对话框替成直接给出路径；剪贴板只核对写入内容、不真写，不动正在用电脑的人的剪贴板。
 */
test("本机网页图片能复制、另存、添加到对话；非图片与内嵌页面仍读不到", async () => {
  const images = await listen((request, response) => {
    if (request.url === "/moved.png") { response.writeHead(302, { location: "/plot.png" }).end(); return; }
    if (request.url === "/data.json") { response.writeHead(200, { "content-type": "application/json" }).end("{}"); return; }
    response.writeHead(200, { "content-type": "image/png", "cache-control": "max-age=60" }).end(PNG);
  });
  const model = await listen((request, response) => {
    request.resume();
    if (!request.url?.includes("chat/completions")) { response.writeHead(404).end(); return; }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const event = (delta: unknown, finish: string | null) => response.write(`data: ${JSON.stringify({ id: "x", created: 1, model: "local-image", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    event({ role: "assistant", content: `结果\n\n![走势图](${images.origin}/plot.png)\n\n![跳转图](${images.origin}/moved.png)` }, null);
    event({}, "stop");
    response.end("data: [DONE]\n\n");
  });
  const { app, page, home } = await launchDesktop();
  try {
    await waitForAppShell(page);
    const base = await backendBaseUrl(page);
    const root = path.join(home, "workspace");
    fs.mkdirSync(root);
    const post = (url: string, body: unknown) => desktopFetch(`${base}${url}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const workspace = await (await post("/workspaces", { name: "本机图片", root_path: root })).json() as { workspace_id: number };
    expect((await post("/configuration/model-connections", { name: "本机图片", base_url: `${model.origin}/v1`, api_key: "isolated-local-test", protocol: "openai", models: [{ model_name: "local-image", context_window_k: 64 }] })).status).toBe(200);
    await page.goto(`app://cosir/sessions/${await unstartedSession(base, workspace.workspace_id)}`);
    await page.getByLabel("消息输入").fill("画图");
    await page.getByRole("button", { name: "发送", exact: true }).click();

    const saved = path.join(home, "saved.png");
    await app.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as never; }, saved);
    await page.evaluate(() => {
      const copied: number[] = [];
      Object.assign(window, { copiedImages: copied });
      navigator.clipboard.write = async ([item]) => { copied.push((await item!.getType("image/png")).size); };
    });

    for (const [index, name] of ["走势图", "跳转图"].entries()) {
      const image = page.getByRole("button", { name: `预览图片 ${name}` });
      await expect.poll(() => image.locator("img").evaluate((element: HTMLImageElement) => element.naturalWidth), { timeout: 30_000 }).toBeGreaterThan(1);
      await image.click();
      const toolbar = page.locator('[data-slot="lightbox-toolbar"]');
      await toolbar.getByRole("button", { name: "另存为" }).click();
      await expect.poll(() => fs.existsSync(saved) && fs.readFileSync(saved).equals(PNG)).toBe(true);
      fs.rmSync(saved);
      await toolbar.getByRole("button", { name: "复制图片" }).click();
      await expect.poll(() => page.evaluate(() => (window as unknown as { copiedImages: number[] }).copiedImages)).toEqual(Array(index + 1).fill(PNG.length));
      await toolbar.getByRole("button", { name: "作为图片添加到对话" }).click();
      await expect(page.locator('[data-slot="composer-image-card"]')).toHaveCount(index + 1);
      await page.keyboard.press("Escape");
      await expect(toolbar).toHaveCount(0);
    }

    // 放行只到图片为止：同一个服务的其他内容，以及内嵌页面读同一张图，仍被浏览器拦下。
    const readable = (url: string, frame: boolean) => page.evaluate(async ([url, frame]) => {
      const attempt = `fetch(${JSON.stringify(url)}).then(() => true, () => false)`;
      if (!frame) return (0, eval)(attempt) as Promise<boolean>;
      const element = document.createElement("iframe");
      element.setAttribute("sandbox", "allow-scripts");
      element.srcdoc = `<script>${attempt}.then((ok) => parent.postMessage({ ok }, "*"))</script>`;
      const answer = new Promise<boolean>((resolve) => window.addEventListener("message", (event) => resolve((event.data as { ok: boolean }).ok), { once: true }));
      document.body.append(element);
      return answer;
    }, [url, frame] as const);
    expect(await readable(`${images.origin}/plot.png?again`, false)).toBe(true);
    expect(await readable(`${images.origin}/data.json`, false)).toBe(false);
    expect(await readable(`${images.origin}/plot.png?frame`, true)).toBe(false);
  } finally {
    await app.close();
    await Promise.all([images.close(), model.close()]);
  }
});
