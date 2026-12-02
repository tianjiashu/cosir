import { describe, expect, it, vi } from "vitest";

const requestJson = vi.hoisted(() => vi.fn());
const jsonRequestInit = vi.hoisted(() => vi.fn((body: unknown, init: RequestInit) => ({ ...init, body })));

vi.mock("@/lib/http/client", () => ({ requestJson, jsonRequestInit }));

describe("configuration API", () => {
  it("routes sub-Agent CRUD to the system or the workspace collection", async () => {
    requestJson.mockResolvedValue({ agent_id: "reviewer" });
    const {
      deleteAgentConfiguration,
      getAgentConfigurations,
      saveAgentConfiguration,
    } = await import("@/lib/api/configuration");
    const input = {
      agent_id: "reviewer",
      role: "child",
      description: "review",
      system_prompt: "read only",
      allowed_tool_groups: ["文件"],
      max_steps: 100,
      model_config_id: null,
      model_settings: {},
    };

    await getAgentConfigurations(null);
    expect(requestJson).toHaveBeenLastCalledWith("/configuration/agents", undefined);
    await getAgentConfigurations(3);
    expect(requestJson).toHaveBeenLastCalledWith("/workspaces/3/configuration/agents", undefined);
    await saveAgentConfiguration(null, null, input, null);
    expect(requestJson).toHaveBeenLastCalledWith("/configuration/agents", expect.objectContaining({ method: "POST" }));
    await saveAgentConfiguration(3, null, input, null);
    expect(requestJson).toHaveBeenLastCalledWith("/workspaces/3/configuration/agents", expect.objectContaining({ method: "POST" }));
    await saveAgentConfiguration(3, "a/b", input, "r1");
    expect(requestJson).toHaveBeenLastCalledWith("/workspaces/3/configuration/agents/a%2Fb", expect.objectContaining({ method: "PUT" }));
    await deleteAgentConfiguration(null, "reviewer");
    expect(requestJson).toHaveBeenLastCalledWith("/configuration/agents/reviewer", { method: "DELETE" });
    await deleteAgentConfiguration(3, "reviewer");
    expect(requestJson).toHaveBeenLastCalledWith("/workspaces/3/configuration/agents/reviewer", { method: "DELETE" });
  });

  it("sends agent model overrides with the base revision the edit started from", async () => {
    jsonRequestInit.mockClear();
    requestJson.mockResolvedValueOnce({ agent_id: "reviewer" });
    const { saveAgentConfiguration } = await import("@/lib/api/configuration");
    await saveAgentConfiguration(null, "reviewer", {
      agent_id: "reviewer",
      role: "child",
      description: "review",
      system_prompt: "read only",
      allowed_tool_groups: ["文件"],
      max_steps: 100,
      model_config_id: null,
      model_settings: { temperature: 0.2 },
    }, "r1");

    expect(requestJson).toHaveBeenCalledWith(
      "/configuration/agents/reviewer",
      expect.objectContaining({ method: "PUT" }),
    );
    expect(jsonRequestInit).toHaveBeenCalledWith(
      expect.objectContaining({ model_config_id: null, base_revision: "r1" }),
      { method: "PUT" },
    );
  });

  it("preserves replace/clear environment operations without version metadata", async () => {
    requestJson.mockResolvedValueOnce({ groups: [] });
    const { updateEnvironmentConfiguration } = await import("@/lib/api/configuration");
    await updateEnvironmentConfiguration({
      FIRECRAWL_API_KEY: { operation: "replace", value: "fc-key" },
      DEFAULT_LANGUAGE: { operation: "clear" },
    });

    expect(jsonRequestInit).toHaveBeenCalledWith(
      {
        changes: {
          FIRECRAWL_API_KEY: { operation: "replace", value: "fc-key" },
          DEFAULT_LANGUAGE: { operation: "clear" },
        },
      },
      { method: "PUT" },
    );
  });
});
