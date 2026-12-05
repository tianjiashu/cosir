import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({
  app: {
    getPath: vi.fn((name: string) => `/default/${name}`),
    setPath: vi.fn(),
  },
}));
vi.mock("electron", () => electron);
import { isolateUserDataInExplicitDataRoot, systemDataRoot } from "@/electron/main/paths";

const original = process.env.CODING_AGENT_DATA_DIR;

beforeEach(() => vi.clearAllMocks());
afterEach(() => {
  if (original === undefined) delete process.env.CODING_AGENT_DATA_DIR;
  else process.env.CODING_AGENT_DATA_DIR = original;
});

describe("CODING_AGENT_DATA_DIR", () => {
  // 潜在缺陷：脚本拼出的变量带首尾空白或换行，原样当路径，数据落进名字带空白的目录，注入后端的也跟着错。
  it("trims surrounding whitespace from an explicit data root", () => {
    process.env.CODING_AGENT_DATA_DIR = "  /data/root\n";
    expect(systemDataRoot()).toBe("/data/root");
    isolateUserDataInExplicitDataRoot();
    expect(electron.app.setPath).toHaveBeenCalledWith("userData", path.join("/data/root", "electron"));
  });

  it("treats an all-whitespace value as not set", () => {
    process.env.CODING_AGENT_DATA_DIR = " \t\n";
    expect(systemDataRoot()).toMatch(/^\/default\//);
    isolateUserDataInExplicitDataRoot();
    expect(electron.app.setPath).not.toHaveBeenCalled();
  });

  it("falls back to the platform data root when unset", () => {
    delete process.env.CODING_AGENT_DATA_DIR;
    expect(systemDataRoot()).toMatch(/^\/default\/(home|userData)$/);
  });
});
