import { describe, expect, it } from "vitest";

import {
  modelSettingsFromForm,
  modelSettingsToForm,
  type ModelSettingsForm,
} from "@/lib/agent-editor/model-settings-form";

describe("model settings form conversion", () => {
  it("将后端 JSON 覆盖项回填为结构化表单值", () => {
    expect(modelSettingsToForm({
      temperature: 0.2,
      top_p: 0.8,
      max_tokens: 4096,
      reasoning_effort: "xhigh",
    })).toEqual({
      temperature: "0.2",
      top_p: "0.8",
      max_tokens: "4096",
      reasoning_effort: "xhigh",
    });
  });

  it("表单之外的字段不回写：后端按未知字段拒绝，读到也不带回去", () => {
    expect(modelSettingsFromForm(modelSettingsToForm({ stream: true, drop_params: false, top_p: 0.5 }))).toEqual({ top_p: 0.5 });
  });

  it("将结构化表单值转换为后端 JSON，并省略未覆盖字段", () => {
    const form: ModelSettingsForm = {
      temperature: "",
      top_p: "0.8",
      max_tokens: "4096",
      reasoning_effort: "high",
    };

    expect(modelSettingsFromForm(form)).toEqual({
      top_p: 0.8,
      max_tokens: 4096,
      reasoning_effort: "high",
    });
  });

  it("拒绝不能转换为模型参数的数字", () => {
    const form = modelSettingsToForm({});
    expect(() => modelSettingsFromForm({ ...form, temperature: "abc" })).toThrow("temperature");
    expect(() => modelSettingsFromForm({ ...form, max_tokens: "1.5" })).toThrow("max_tokens");
  });
});
