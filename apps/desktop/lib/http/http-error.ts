export class HttpError extends Error {
  readonly status: number;
  readonly code?: string;
  /** 后端 `detail` 对象原样保留，供需要结构化明细的调用方读取（如 Skill 导入冲突的 `conflict`）。 */
  readonly detail?: Record<string, unknown>;

  constructor(
    message: string,
    options: {
      status: number;
      code?: string;
      detail?: Record<string, unknown>;
    },
  ) {
    super(message);
    this.name = "HttpError";
    this.status = options.status;
    this.code = options.code;
    this.detail = options.detail;
  }
}

/**
 * 解析本机后端的 HTTP 错误响应。
 *
 * 后端错误体只有两类（形状的唯一构造点是后端 `app/api/error_response.py`）：结构化错误
 * `{detail: {code, message, ...}}`，与不带 code 的 `{detail: "..."}`。这里统一转换为 HttpError，
 * 调用方无需理解响应包装层。
 */
export async function parseHttpError(response: Response): Promise<HttpError> {
  const body = await response.text();

  try {
    const { detail } = JSON.parse(body) as { detail?: unknown };

    if (isRecord(detail) && typeof detail.message === "string") {
      return new HttpError(detail.message, {
        status: response.status,
        code: typeof detail.code === "string" ? detail.code : undefined,
        detail,
      });
    }

    if (typeof detail === "string") {
      return new HttpError(detail, { status: response.status });
    }
  } catch {
    // 非 JSON 响应使用状态码作为安全的默认错误信息。
  }

  return new HttpError(`HTTP request failed with status ${response.status}`, {
    status: response.status,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
