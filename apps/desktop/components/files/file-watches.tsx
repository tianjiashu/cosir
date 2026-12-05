import { useShallow } from "zustand/react/shallow";

import type { FileScope } from "@/lib/files/file-scope";
import { useFileWatchStore } from "@/lib/files/file-watch-store";
import { useFileWatch } from "@/lib/files/use-file-watch";

function ScopeWatch({ scope }: { scope: FileScope }) {
  const paths = useFileWatchStore(useShallow((state) => Object.keys(state.byScope[scope.key]?.paths ?? {})));
  useFileWatch(scope, paths);
  return null;
}

/**
 * 文件监听的唯一挂载点（AppLayout）：为每个有登记的来源（工作区或本机）维持一条连接（`useFileWatch`：连上与每次
 * 变化都整体重读）。面板关着时，对话里的交付物卡片照样收得到「文件变了」；没有任何登记时没有连接。
 */
export function FileWatches() {
  const scopes = useFileWatchStore(useShallow((state) => Object.values(state.byScope).map((entry) => entry.scope)));
  return scopes.map((scope) => <ScopeWatch key={scope.key} scope={scope} />);
}
