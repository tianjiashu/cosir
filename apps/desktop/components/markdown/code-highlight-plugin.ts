import type { CodeHighlighterPlugin, HighlightOptions } from "streamdown";
import type { TokensResult } from "shiki/core";
import { bundledLanguagesInfo } from "shiki/langs";

import { HIGHLIGHT_THEMES, languageHighlighter, plainTokens, readyHighlighter } from "@/lib/syntax/highlighter";
import { highlightLanguageOfFence } from "@/lib/syntax/code-language";

/** 首次用到某个语言时，等它加载完再着色的代码块（同一段代码的多个回调合并成一次计算）。 */
const waiting = new Map<string, Set<(result: TokensResult) => void>>();

/**
 * 着色一个代码块：每次调用都当场给出结果，不返回 null。
 *
 * Streamdown 代码块显示的就是这个结果：它在首次挂载时存下当时的原文，之后只在拿到返回值或回调时才更新。
 * 返回 null 又不回调，代码块就会停在第一次挂载时的内容上（流式回复停在第一个片段，文件预览不随文件变化）。
 * 因此语言已就绪时当场着色，其余情况（不认识的语言、加载中、加载失败、引擎没初始化）当场给原文；语言还在加载时
 * 另登记回调，加载完成后用着色结果替换原文。
 *
 * 加载完成时，同一语言的全部回调在同一次同步调用里按登记顺序交出，React 合并成一次渲染：同一代码块先后几个版本的
 * 结果不会让旧版本盖住新版本。加载失败（含引擎缺失）时不回调，原文已经显示，不需要再交。
 */
function highlight({ code, language }: HighlightOptions, callback?: (result: TokensResult) => void): TokensResult {
  const lang = highlightLanguageOfFence(language);
  if (!lang) return plainTokens(code);
  const highlighter = readyHighlighter(lang);
  if (highlighter) return highlighter.codeTokens(code);
  if (callback) awaitLanguage(lang, code, callback);
  return plainTokens(code);
}

function awaitLanguage(lang: string, code: string, callback: (result: TokensResult) => void): void {
  const key = `${lang}\u0000${code}`;
  const pending = waiting.get(key);
  if (pending) {
    pending.add(callback);
    return;
  }
  waiting.set(key, new Set([callback]));
  void languageHighlighter(lang).then((loaded) => {
    const callbacks = waiting.get(key)!;
    waiting.delete(key);
    if (!loaded) return;
    const result = loaded.codeTokens(code);
    for (const deliver of callbacks) deliver(result);
  });
}

/**
 * Markdown 代码块（Streamdown）的着色插件：用全应用唯一的着色服务（`lib/syntax/highlighter.ts`），与文件阅读器、
 * diff 同一套语法与主题。取代 `@streamdown/code` 自带的那份（它会另建一个 Shiki 实例）。
 *
 * 契约是 Streamdown 的，`highlight` 必须总有结果（见上）：实现的返回类型声明为非空，返回 null 编译不过。不缓存结果：
 * Streamdown 只在代码或语言变了时才调用。主题由服务决定，忽略调用方传的 `themes`。
 */
export const codeHighlightPlugin: CodeHighlighterPlugin = {
  name: "shiki",
  type: "code-highlighter",
  supportsLanguage: (language) => highlightLanguageOfFence(language) !== null,
  getSupportedLanguages: () => bundledLanguagesInfo.map((info) => info.id) as ReturnType<CodeHighlighterPlugin["getSupportedLanguages"]>,
  getThemes: () => [HIGHLIGHT_THEMES.light, HIGHLIGHT_THEMES.dark],
  highlight,
};
