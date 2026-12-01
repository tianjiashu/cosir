/**
 * 厂商原话：受控文案之下的一行（如「此模型要求开启 30 天数据保留」），供用户对照厂商文档排查。
 * 内容是外部文本，只作纯文字显示；可折行、可选中复制。只在模型配置页用。
 */
export function VendorMessage({ children }: { children: string }) {
  return <p className="text-muted-foreground text-2xs break-words whitespace-pre-wrap select-text">{children}</p>;
}
