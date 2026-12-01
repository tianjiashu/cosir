import { useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { CheckIcon, SearchIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { formatKeys, matchesShortcut } from "@/lib/keyboard/shortcuts";
import { toggleSelection } from "@/lib/selection/range-selection";
import { cn } from "@/lib/utils";
import type { ModelDiscovery } from "./use-model-discovery";
import { VendorMessage } from "./vendor-message";

/**
 * 从远端模型目录里勾选要加入的模型；目录拉不到时在列表的位置写明原因（有厂商原话时附在其下）并可重试。
 * 下方总有手动输入：兼容接口常常不提供目录，或目录里没有要用的模型。
 * 列表显示模型的展示名（没有则用模型名），选中集合仍按模型名记。
 *
 * 勾选沿用文件管理器的手势，但以复选框为主入口：单击切换（误点不会清掉已选的），Shift+单击连选一段，
 * ⌘/Ctrl+单击与单击相同；键盘 ↑↓ 移动、空格切换、Shift+空格连选，`selectAllModels` 全选当前搜索结果。
 * 已在连接下的模型显示为「已添加」且不可选。选中集合由调用方持有。
 */
export function ModelPicker({
  discovery,
  onRetry,
  selected,
  existing,
  onChange,
  disabled = false,
}: {
  discovery: ModelDiscovery;
  onRetry: () => void;
  selected: ReadonlySet<string>;
  existing: ReadonlySet<string>;
  onChange: (next: Set<string>) => void;
  disabled?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [manual, setManual] = useState("");
  const anchor = useRef<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const discovered = useMemo(
    () => (discovery.status === "ready"
      ? discovery.models.map((model) => ({ name: model.model_name, label: model.display_name ?? model.model_name }))
      : []),
    [discovery],
  );
  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return needle
      ? discovered.filter((model) => model.name.toLowerCase().includes(needle) || model.label.toLowerCase().includes(needle))
      : discovered;
  }, [discovered, query]);
  const selectable = visible.map((model) => model.name).filter((name) => !existing.has(name));

  const toggle = (name: string, range: boolean) => {
    onChange(toggleSelection(selectable, selected, name, { anchor: anchor.current, range }));
    anchor.current = name;
  };
  const setVisible = (checked: boolean) => {
    const next = new Set(selected);
    for (const name of selectable) {
      if (checked) next.add(name);
      else next.delete(name);
    }
    onChange(next);
  };
  const moveFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    if (matchesShortcut(event, "selectAllModels")) {
      event.preventDefault();
      setVisible(true);
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const rows = [...(listRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
    const index = rows.indexOf(document.activeElement as HTMLButtonElement);
    rows[Math.max(0, Math.min(rows.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)))]?.focus();
  };
  const addManual = () => {
    const name = manual.trim();
    if (!name || existing.has(name)) return;
    onChange(new Set([...selected, name]));
    setManual("");
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-col gap-2">
      {discovery.status === "ready" ? (
        <>
          <div className="relative">
            <SearchIcon className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2" />
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={`搜索 ${discovered.length} 个模型`}
              aria-label="搜索模型"
              className="h-8 pl-8 text-xs"
              disabled={disabled}
            />
          </div>
          <div className="text-muted-foreground flex items-center gap-2 text-xs">
            <span className="flex-1">按住 {formatKeys("shift")} 单击可连选</span>
            <button type="button" className="hover:text-foreground focus-ring rounded px-1" disabled={disabled || selectable.length === 0} onClick={() => setVisible(true)}>全选</button>
            <button type="button" className="hover:text-foreground focus-ring rounded px-1" disabled={disabled} onClick={() => setVisible(false)}>全不选</button>
          </div>
          <div
            ref={listRef}
            role="group"
            aria-label="可选模型"
            onKeyDown={moveFocus}
            className="border-border/70 max-h-72 min-h-24 overflow-y-auto rounded-md border p-1"
          >
            {visible.length === 0 && <p className="text-muted-foreground px-2 py-4 text-center text-xs">没有匹配的模型</p>}
            {visible.map(({ name, label }) => {
              const added = existing.has(name);
              const checked = added || selected.has(name);
              return (
                <button
                  key={name}
                  type="button"
                  role="checkbox"
                  aria-checked={checked}
                  disabled={disabled || added}
                  // Shift 会让浏览器顺带选中文字，按下时阻止默认行为即可，不影响点击。
                  onMouseDown={(event: MouseEvent) => { if (event.shiftKey) event.preventDefault(); }}
                  onClick={(event) => toggle(name, event.shiftKey)}
                  className={cn(
                    "hover:bg-muted focus-ring flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm disabled:hover:bg-transparent",
                    added && "text-muted-foreground",
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "flex size-4 shrink-0 items-center justify-center rounded-sm border",
                      checked ? "border-primary bg-primary text-primary-foreground" : "border-input",
                      added && "opacity-50",
                    )}
                  >
                    {checked && <CheckIcon className="size-3" />}
                  </span>
                  <span className="min-w-0 flex-1 truncate" title={name}>{label}</span>
                  {added && <span className="text-xs">已添加</span>}
                </button>
              );
            })}
          </div>
        </>
      ) : (
        // 提示居中；失败是要读的内容（原因可能几行，还带厂商原话），左对齐并用错误色，与草稿行上的测试失败一致。
        <div
          role="group"
          aria-label="可选模型"
          className={cn(
            "text-muted-foreground border-border/70 flex min-h-24 min-w-0 flex-col justify-center gap-1.5 rounded-md border border-dashed px-3 py-4 text-xs",
            discovery.status === "failed" ? "items-start text-left" : "items-center text-center",
          )}
        >
          {discovery.status === "idle" && "填好地址和 Key 后自动获取模型"}
          {discovery.status === "loading" && (
            <span className="flex items-center gap-2"><Spinner className="size-3.5" label={null} />正在获取模型列表…</span>
          )}
          {discovery.status === "empty" && <p>{discovery.reason}</p>}
          {discovery.status === "failed" && (
            <>
              <p className="text-destructive">{discovery.reason}</p>
              {discovery.vendorMessage && <VendorMessage>{discovery.vendorMessage}</VendorMessage>}
            </>
          )}
          {(discovery.status === "empty" || discovery.status === "failed") && (
            <Button variant="outline" size="xs" className="mt-1" disabled={disabled} onClick={onRetry}>重新获取</Button>
          )}
        </div>
      )}
      <Input
        value={manual}
        onChange={(event) => setManual(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          addManual();
        }}
        placeholder="手动输入模型名称，回车加入"
        aria-label="手动输入模型名称"
        className="h-8 text-xs"
        disabled={disabled}
      />
    </div>
  );
}
