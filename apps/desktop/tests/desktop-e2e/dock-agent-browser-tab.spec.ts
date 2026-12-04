import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";

import { backendBaseUrl, desktopFetch, launchDesktop, unstartedSession, waitForAppShell } from "./desktop-app";

type Message = { role: string; tool_call_id?: string };

/**
 * Agent 经工具开的网页走完整链路（真实宿主 + 后端 + 本机假模型）进到停靠区：出现在标签条上，但不展开面板、
 * 不抢激活项；用户点它才看到。
 */
test("Agent 用浏览器开的网页进到标签条，不自动展开面板、不激活", async () => {
  const testInfo = test.info();
  const page_ = http.createServer((_request, response) => {
    response.end("<title>Agent 验收页</title><h1>Agent 打开的页面</h1>");
  });
  await new Promise<void>((resolve) => page_.listen(0, "127.0.0.1", resolve));
  const pageUrl = `http://127.0.0.1:${(page_.address() as AddressInfo).port}/`;

  const model = http.createServer(async (request, response) => {
    if (!request.url?.includes("chat/completions")) { response.writeHead(404).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const messages = body.messages as Message[];
    const done = (id: string) => messages.some((m) => m.role === "tool" && m.tool_call_id === id);
    let call: { id: string; name: string; args: Record<string, unknown> } | null = null;
    if (body.tools) {
      if (!done("load-browser")) call = { id: "load-browser", name: "tool_search", args: { query: "select:browser_navigate", max_results: 1 } };
      else if (!done("open-page")) call = { id: "open-page", name: "browser_navigate", args: { url: pageUrl, new_tab: true } };
    }
    const envelope = { id: "chatcmpl-dock-agent-tab", created: 1, model: "dock-agent-tab-test" };
    if (!body.stream) {
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ...envelope, object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "页面已打开。" }, finish_reason: "stop" }] }));
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const event = (delta: unknown, finish: string | null) => response.write(`data: ${JSON.stringify({ ...envelope,
      object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    if (call) {
      event({ role: "assistant", tool_calls: [{ index: 0, id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, null);
      event({}, "tool_calls");
    } else { event({ role: "assistant", content: "页面已打开。" }, null); event({}, "stop"); }
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));

  const { app, page, home } = await launchDesktop();
  try {
    await waitForAppShell(page);
    const base = await backendBaseUrl(page);
    const root = path.join(home, "workspace");
    fs.mkdirSync(root);
    const workspace = await (await desktopFetch(`${base}/workspaces`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Agent 网页验收", root_path: root }) })).json() as { workspace_id: number };
    const session = await unstartedSession(base, workspace.workspace_id);
    const models = await desktopFetch(`${base}/configuration/model-connections`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Dock Agent Tab E2E", base_url: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`,
        api_key: "isolated-local-test", protocol: "openai", models: [{ model_name: "dock-agent-tab-test", context_window_k: 64 }] }) });
    expect(models.status, await models.clone().text()).toBe(200);
    await page.goto(`app://cosir/sessions/${session}`);

    await page.getByLabel("消息输入").fill("打开验收页");
    // 首条消息点「发送」：模型目录还在加载时按钮禁用，点击会自动等到它可用（回车不会等）。
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect(page.getByText("页面已打开。")).toBeVisible({ timeout: 30_000 });

    // Run 结束了，面板仍收着：Agent 开网页不打断用户。
    const panel = page.locator("aside[data-dock]");
    await expect(page.locator("aside[data-dock-panel]")).toHaveCount(0);

    await page.getByRole("button", { name: "打开右侧面板" }).click();
    const agentTab = panel.getByRole("tab", { name: "Agent 验收页" });
    await expect(agentTab).toHaveAttribute("aria-selected", "false");
    await page.screenshot({ path: testInfo.outputPath("agent-tab-unselected.png") });
    await agentTab.click();
    await expect(agentTab).toHaveAttribute("aria-selected", "true");
  } finally {
    await app.close();
    for (const server of [model, page_]) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});
