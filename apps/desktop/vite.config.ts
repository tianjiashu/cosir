import { devServerCacheDirPlugin } from "./scripts/dev-server-cache-dir-plugin";
import { pdfAssetsPlugin } from "./scripts/pdf-assets-plugin";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react-swc";
import path from "node:path";

const MARKDOWN_PACKAGE_PREFIXES = [
  "bail",
  "ccount",
  "character-",
  "comma-separated",
  "decode-",
  "devlop",
  "entities",
  "estree-util-",
  "extend",
  "hast-",
  "hastscript",
  "html-",
  "inline-style-parser",
  "is-plain-obj",
  "longest-streak",
  "markdown-table",
  "mdast-",
  "micromark",
  "property-information",
  "rehype-",
  "remark-",
  "space-separated",
  "stringify-entities",
  "style-to-",
  "trim-lines",
  "trough",
  "unified",
  "unist-",
  "vfile",
  "web-namespaces",
  "zwitch",
];

function getPackageName(moduleId: string): string | null {
  const normalizedId = moduleId.replaceAll("\\", "/");
  const marker = "/node_modules/";
  const markerIndex = normalizedId.lastIndexOf(marker);
  if (markerIndex < 0) return null;
  const segments = normalizedId.slice(markerIndex + marker.length).split("/");
  return segments[0].startsWith("@") ? segments.slice(0, 2).join("/") : segments[0];
}

function isMarkdownPackage(packageName: string): boolean {
  return packageName === "parse5" || packageName === "streamdown" || packageName.startsWith("@streamdown/")
    || packageName === "marked" || packageName === "katex" || packageName === "mermaid"
    || packageName.startsWith("@mermaid-js/") || packageName === "shiki" || packageName.startsWith("@shikijs/")
    || MARKDOWN_PACKAGE_PREFIXES.some((prefix) => packageName.startsWith(prefix));
}

function getVendorChunk(packageName: string): string | undefined {
  if (packageName.startsWith("@codemirror/lang-") && packageName !== "@codemirror/lang-markdown") return undefined;
  // 按需加载的语言（CodeMirror 的语言数据、Shiki 的语法）各自成块：收进 vendor 包就会随首屏一起预加载。
  if (packageName === "@codemirror/language-data" || packageName === "@shikijs/langs") return undefined;
  if (["react", "react-dom", "scheduler", "use-sync-external-store"].includes(packageName)) {
    return "vendor-react";
  }
  if (["@assistant-ui/react-markdown", "@assistant-ui/react-streamdown"].includes(packageName)) {
    return "vendor-markdown";
  }
  if (packageName.startsWith("@assistant-ui/") || packageName === "assistant-stream") {
    return "vendor-assistant-ui";
  }
  if (packageName === "pdfjs-dist") return "vendor-pdf";
  if (packageName === "@react-symbols/icons") return "vendor-file-icons";
  if (isMarkdownPackage(packageName)) return "vendor-markdown";
  if (["react-diff-view", "diff"].includes(packageName)) return "vendor-content";
  if (packageName === "react-router" || packageName === "react-router-dom" || packageName === "@remix-run/router") {
    return "vendor-router";
  }
  if (
    packageName.startsWith("@base-ui/") ||
    packageName.startsWith("@floating-ui/") ||
    packageName.startsWith("@radix-ui/") ||
    packageName.startsWith("radix-ui/") ||
    packageName === "class-variance-authority" ||
    packageName === "clsx" ||
    packageName === "floating-ui" ||
    packageName === "lucide-react" ||
    packageName === "react-remove-scroll" ||
    packageName === "react-remove-scroll-bar" ||
    packageName === "react-style-singleton" ||
    packageName === "react-textarea-autosize" ||
    packageName === "tailwind-merge" ||
    packageName.startsWith("use-")
  ) {
    return "vendor-shared";
  }
  // Small uncategorised runtime helpers are kept with the shared UI boundary.
  // Keeping one owner for this dependency family prevents Rollup from creating
  // a vendor-ui <-> vendor-runtime cycle while retaining a stable cache chunk.
  return "vendor-shared";
}

const DEV_SERVER_PORT = 3000;

export default defineConfig(({ command }) => {
  // Vite 决定 NODE_ENV 的规则是 `process.env.NODE_ENV || mode`，且仅在未设置时才回退到
  // 默认值；因此外部环境（IDE/终端）注入的 NODE_ENV=production 会让 dev 被当作生产模式：
  // 依赖预构建会产出生产版 React（react-jsx-dev-runtime 的 jsxDEV 被置空），页面启动即抛
  // `_jsxDEV is not a function` 而白屏。这里按命令语义归一 NODE_ENV（serve=development、
  // build=production），使构建结果不再受外部环境污染。
  process.env.NODE_ENV = command === "serve" ? "development" : "production";

  return {
    plugins: [react(), pdfAssetsPlugin(), devServerCacheDirPlugin(DEV_SERVER_PORT)],
    resolve: {
      alias: { "@": path.resolve(__dirname, ".") },
    },
    server: {
      host: "127.0.0.1",
      port: DEV_SERVER_PORT,
      strictPort: true,
      // 开发期改代码不推到正在用的页面（不热替换、不整页刷新），用户刷新时才加载新代码；
      // 新代码仍随请求现编译，刷新即生效。见 `scripts/run-electron-dev.mjs`。
      hmr: false,
    },
    build: {
      outDir: path.resolve(__dirname, "..", "..", "target", "frontend"),
      emptyOutDir: true,
      rollupOptions: {
        // 第二个入口是卡片试画页面（`src/widget-check.ts`），由宿主在看不见的窗口里打开。
        input: ["index.html", "widget-check.html"].map((page) => path.resolve(__dirname, page)),
        output: {
          manualChunks(id) {
            const packageName = getPackageName(id);
            return packageName ? getVendorChunk(packageName) : undefined;
          },
        },
      },
    },
  };
});
