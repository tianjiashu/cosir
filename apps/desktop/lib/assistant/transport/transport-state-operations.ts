import { isActiveRunStatus, type TransportState } from "@/lib/assistant/contract";

/** Count the canonical messages of a transport snapshot (queued inputs excluded). */
export function transportMessageCount(state: TransportState): number {
  return state.messages.length;
}

/** 当前活动是否处于活动态（运行中或挂起）；Session 尚无 Run 时为 false。 */
export function isActivityActive(state: TransportState): boolean {
  return isActiveRunStatus(state.activity?.status);
}

/** Perform the shallow runtime guard used by the Assistant UI state bridge. */
function isTransportState(value: unknown): value is TransportState {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { messages?: unknown; activity?: unknown };
  if (!Array.isArray(candidate.messages)) return false;
  return candidate.activity === null
    || (typeof candidate.activity === "object"
      && typeof (candidate.activity as { status?: unknown }).status === "string");
}

/**
 * 收窄 thread selector 暴露的 external state。
 *
 * assistant-ui 通过 adapter 提交 external state，渲染树在不同 runtime 下的可得性并不一致：
 * 尚未提交时，以及只携带 messages 的只读 core 作用域下，``thread.state`` 都不是 Transport
 * state。因此读取端统一经本函数收窄，而不是在组件里用 ``as unknown as TransportState``
 * 把不可信值断言成契约类型。
 */
export function readRuntimeTransportState(value: unknown): TransportState | null {
  return isTransportState(value) ? value : null;
}
