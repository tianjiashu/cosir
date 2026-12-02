import { siModelcontextprotocol } from "simple-icons";

import type { BrandIcon } from "@/lib/brand/brand-icons";
import { cn } from "@/lib/utils";

/**
 * 带底板的品牌图标（卡片里一行的开头，同连接器卡片）：圆角方块、细边框，里面是品牌色的图标。
 *
 * 品牌色接近纯黑或纯白的（Notion、GitHub、Vercel 是黑色）在深色或浅色主题下会看不见，这类改用前景色；判断只在这里。
 * 认不出品牌时画 MCP 图标（同样跟随前景色）。只画内置路径，不联网（见 `brand-icons`）。
 */
export function BrandTile({ brand, className }: { brand: BrandIcon | null; className?: string }) {
  const icon = brand ?? siModelcontextprotocol;
  const fill = brand && !nearBlackOrWhite(brand.hex) ? `#${brand.hex}` : "currentColor";
  return (
    <span
      className={cn("border-border/70 bg-background text-foreground flex size-7 shrink-0 items-center justify-center rounded-md border", className)}
      aria-hidden="true"
    >
      <svg viewBox="0 0 24 24" className="size-4" fill={fill}>
        <path d={icon.path} />
      </svg>
    </span>
  );
}

/** 相对亮度接近 0 或 1：在深色或浅色底上会与背景融在一起。 */
function nearBlackOrWhite(hex: string): boolean {
  const [r, g, b] = [0, 2, 4].map((at) => {
    const channel = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  return luminance < 0.03 || luminance > 0.9;
}
