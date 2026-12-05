import { describe, expect, it } from "vitest";

import { HttpError, parseHttpError } from "@/lib/http/http-error";

describe("parseHttpError", () => {
  it("parses a structured error", async () => {
    const error = await parseHttpError(new Response(
      JSON.stringify({ detail: { code: "PROPOSAL_UNAVAILABLE", message: "这个提议已不可用", retryable: false } }),
      { status: 409 },
    ));

    expect(error).toBeInstanceOf(HttpError);
    expect(error).toMatchObject({
      status: 409,
      code: "PROPOSAL_UNAVAILABLE",
      message: "这个提议已不可用",
    });
  });

  // 框架自带的路由 404 仍是字符串 detail：不复述原文，只留状态码。
  it("treats a string detail as unstructured", async () => {
    const error = await parseHttpError(new Response(JSON.stringify({ detail: "Not Found" }), { status: 404 }));

    expect(error).toMatchObject({ status: 404, code: undefined, message: "HTTP request failed with status 404" });
  });

  it("does not expose an unstructured response body", async () => {
    const error = await parseHttpError(new Response("backend stack trace", { status: 500 }));

    expect(error).toMatchObject({
      status: 500,
      message: "HTTP request failed with status 500",
    });
  });

  it("keeps the detail object so callers can read structured payloads", async () => {
    const error = await parseHttpError(new Response(
      JSON.stringify({ detail: { code: "skill_import_conflict", message: "冲突", conflict: { name: "review" } } }),
      { status: 409 },
    ));

    expect(error.code).toBe("skill_import_conflict");
    expect(error.detail?.conflict).toEqual({ name: "review" });
  });
});
