import { describe, expect, it } from "vitest";

import { capabilitySummary, formatContextWindow } from "@/components/configuration/models/capability-summary";
import { connectionFieldsComplete } from "@/components/configuration/models/connection-fields";
import { newModelDraft } from "@/components/configuration/models/model-draft";
import { modelConfigFields } from "@/components/configuration/models/model-protocols";
import type { DiscoveredModel } from "@/lib/api/model-connections";

describe("能力摘要", () => {
  it("上下文窗口满一千 K 且整千写成 M，否则写 K", () => {
    expect(formatContextWindow(128)).toBe("128K");
    expect(formatContextWindow(1000)).toBe("1M");
    expect(formatContextWindow(2000)).toBe("2M");
    expect(formatContextWindow(1500)).toBe("1500K");
    expect(formatContextWindow(999)).toBe("999K");
  });

  it("不能看图不写「图片」，没有档位不写强度", () => {
    expect(capabilitySummary({ context_window_k: 1000, supports_image: true, effort_levels: ["low", "medium", "high", "xhigh", "max"] })).toBe("1M · 图片 · 强度 5 档");
    expect(capabilitySummary({ context_window_k: 128, supports_image: false, effort_levels: ["low", "high", "max"] })).toBe("128K · 强度 3 档");
    expect(capabilitySummary({ context_window_k: 200, supports_image: true, effort_levels: [] })).toBe("200K · 图片");
  });
});

describe("构造提交的模型字段", () => {
  const saved = { model_name: "m", context_window_k: 200, supports_image: true, effort_levels: ["low", "high", "max"] as const, config_id: "c/m", connection_id: "c" };

  it("手上有档位（发现结果或已保存的）就带上，不分协议；没有就不带、由后端写入固定档位", () => {
    expect(modelConfigFields(saved)).toEqual({ model_name: "m", context_window_k: 200, supports_image: true, effort_levels: ["low", "high", "max"] });
    expect(modelConfigFields({ ...saved, effort_levels: [] })).toMatchObject({ effort_levels: [] });
    expect(modelConfigFields({ ...saved, effort_levels: null })).toEqual({ model_name: "m", context_window_k: 200, supports_image: true });
  });

  it("只提交模型字段：config_id、connection_id 不带出去", () => {
    expect(Object.keys(modelConfigFields(saved)).sort()).toEqual(["context_window_k", "effort_levels", "model_name", "supports_image"]);
  });
});

describe("新选中的模型草稿", () => {
  const claude: DiscoveredModel = { model_name: "claude-opus-5-5", display_name: "Claude Opus 5.5", context_window_k: 1000, supports_image: true, effort_levels: ["low", "medium", "high", "xhigh", "max"] };
  const bare: DiscoveredModel = { model_name: "qwen-a", display_name: null, context_window_k: null, supports_image: null, effort_levels: null };

  it("三项能力原样取自发现结果，行标题用展示名", () => {
    expect(newModelDraft("claude-opus-5-5", claude)).toEqual({
      fields: { model_name: "claude-opus-5-5", context_window_k: 1000, supports_image: true, effort_levels: ["low", "medium", "high", "xhigh", "max"] },
      title: "Claude Opus 5.5",
      test: { kind: "idle" },
    });
  });

  it("接口没报能力：用默认值、不带档位；手动输入的模型同样", () => {
    const expected = { fields: { model_name: "qwen-a", context_window_k: 128, supports_image: false }, title: "qwen-a", test: { kind: "idle" } };
    expect(newModelDraft("qwen-a", bare)).toEqual(expected);
    expect(newModelDraft("qwen-a", undefined)).toEqual(expected);
  });

  it("接口只报了部分能力：报了的预填，没报的用默认值", () => {
    const partial: DiscoveredModel = { ...bare, context_window_k: 1048, effort_levels: ["low", "high", "max"] };
    expect(newModelDraft("qwen-a", partial).fields).toEqual({ model_name: "qwen-a", context_window_k: 1048, supports_image: false, effort_levels: ["low", "high", "max"] });
  });
});

describe("连接字段是否填够", () => {
  // 目的：两种协议同一条规则（Anthropic 协议也接兼容地址）；潜在缺陷：某个协议放过空地址，请求发到看不见的默认地址。
  it("不分协议，名称、地址、Key 都必填", () => {
    expect(connectionFieldsComplete({ name: "Packy", base_url: "https://x/v1", api_key: "sk" })).toBe(true);
    expect(connectionFieldsComplete({ name: "Packy", base_url: "https://x/v1", api_key: " " })).toBe(false);
    expect(connectionFieldsComplete({ name: "Packy", base_url: " ", api_key: "sk" })).toBe(false);
    expect(connectionFieldsComplete({ name: " ", base_url: "https://x/v1", api_key: "sk" })).toBe(false);
  });
});
