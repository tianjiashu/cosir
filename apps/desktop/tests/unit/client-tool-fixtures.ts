import { ClientToolRegistry, type ClientToolCall } from "@/electron/main/client-tools/client-tool-registry";
import contract from "@/electron/main/client-tools/contract.json";

const registry = new ClientToolRegistry(contract.tools);

/** 后端随浏览器工具带来的标签上下文（线上形状）。 */
export const TAB_CONTEXT = { limits: { per_session: 5, total: 20 }, download_dir: "/ws/.cosir/Download", display_session_id: 3 };

/** 一次工具调用按真实信封经注册表校验后的样子：参数不合契约时与生产一样抛 `INVALID_PARAMS`。 */
export function toolCall(name: string, args: Record<string, unknown>, context: Record<string, unknown> = TAB_CONTEXT): ClientToolCall {
  return registry.parse({ name, session_id: 7, arguments: args, context, timeout_ms: 60_000 }).call;
}
