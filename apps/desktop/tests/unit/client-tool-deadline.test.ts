import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { budgetSignal, withinDeadline } from "@/electron/main/client-tools/deadline";
import { HostMethodError } from "@/electron/main/host-link/method-registry";

/** 客户端工具的时限：到点以 `DEADLINE_EXCEEDED` 答复并停下执行，取消仍按取消答复，提前截止的预算同一个码。 */

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("client tool deadlines", () => {
  it("answers DEADLINE_EXCEEDED when the work does not finish in time, and stops the work", async () => {
    let seen: AbortSignal | null = null;
    const call = withinDeadline("demo_tool", 30_000, new AbortController().signal, (signal) => {
      seen = signal;
      return new Promise(() => {});
    });
    const outcome = call.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(seen!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await outcome;
    expect(error).toBeInstanceOf(HostMethodError);
    expect((error as HostMethodError).code).toBe("DEADLINE_EXCEEDED");
    expect((error as HostMethodError).message).toBe("demo_tool did not finish within 30 seconds");
    expect(seen!.aborted).toBe(true);
  });

  it("keeps a cancellation as a cancellation", async () => {
    const controller = new AbortController();
    const reason = new HostMethodError("CANCELLED", "cancelled");
    const call = withinDeadline("demo_tool", 30_000, controller.signal, () => new Promise(() => {}));
    controller.abort(reason);
    await expect(call).rejects.toBe(reason);
  });

  it("ends a budget with a DEADLINE_EXCEEDED reason", async () => {
    const signal = budgetSignal(300_000, "out of time");
    await vi.advanceTimersByTimeAsync(299_999);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((signal.reason as HostMethodError).code).toBe("DEADLINE_EXCEEDED");
  });
});
