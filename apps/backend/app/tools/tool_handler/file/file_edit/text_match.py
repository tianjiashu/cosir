"""原文匹配：``edit_file`` 定位要改的文本，失败时给出最接近的几行。

只认与文件原文完全一致的片段，且默认必须唯一命中。曾经用过一条逐级放宽的模糊匹配链（空白、缩进、
转义、Unicode、首尾行锚定），它在第一个「找到了」的级别就停，靠后的级别按相似度定位，会把改动落到
另一处相似的代码上、仍报成功，模型也因此学不到自己的 ``old_string`` 写错了。精确失败的代价只是
重试一次，所以不再容忍差异；最近行提示保留，它是重试时最有用的信息。只差行首空白时不给模糊候选，
而是点明哪一行差了什么（诊断，不放行）：模型拿到一句 no exact match 只能猜，曾为此去查换行符。

每条消息自带下一步，可照抄的片段一律放在最后：调用方若再往后拼文字，会粘在片段最后一行上被模型抄走
（曾经统一追加「重读文件再试」，既粘连，又对「命中多处」「缩进诊断」给错方向）。纯逻辑，不读写文件。
"""

from difflib import SequenceMatcher

from app.tools.tool_handler.file.numbered_line import render_line


class TextMatchError(ValueError):
    """原文没有命中或命中多处；消息是给模型的完整说明（含下一步），调用方原样转交、不再往后追加。"""


def locate_exact(content: str, old: str, *, replace_all: bool = False) -> tuple[tuple[int, int], ...]:
    """``old`` 在 ``content`` 里原样出现的位置，按 ``[start, end)`` 升序、互不重叠（与 ``str.replace`` 同口径）。

    ``content`` 是模型看到的文本（``FileLines.text``）；替换由 ``FileLines.replaced`` 在原文上做，这里只定位，
    否则替换会落在丢了原终止符的文本上。``replace_all`` 为 False 时要求恰好出现一次。``old`` 为空由调用方
    保证不会出现。

    异常:
        TextMatchError: 没有命中，或不允许多处时命中多处。
    """

    count = content.count(old)
    if count == 0:
        indentation = _indentation_mismatch(old, content)
        if indentation:
            raise TextMatchError(f"no exact match for old_string in the file, but {indentation}")
        hint = find_closest_lines(old, content)
        if not hint:
            raise TextMatchError(
                "no exact match for old_string in the file, and no similar lines were found; "
                "check that this is the file you meant to edit."
            )
        raise TextMatchError(
            "no exact match for old_string in the file. The most similar sections are below; "
            f"copy the text after → exactly:\n{hint}"
        )
    if count > 1 and not replace_all:
        raise TextMatchError(
            f"old_string matches {count} places in the file ({_occurrence_lines(content, old, count)}). "
            "Add surrounding lines to make it unique, or set replace_all to true to replace "
            "every occurrence."
        )
    spans: list[tuple[int, int]] = []
    start = content.find(old)
    while start != -1:
        spans.append((start, start + len(old)))
        start = content.find(old, start + len(old))
    return tuple(spans)


def _occurrence_lines(content: str, old: str, count: int, shown: int = 5) -> str:
    """命中处的起始行号，如 ``lines 12, 48``；超过 ``shown`` 处只列前几处并注明还有几处。

    模型据此知道该往哪一处补上下文；按 ``str.count`` 的口径（不重叠）逐处查找。
    """

    lines: list[int] = []
    start = content.find(old)
    while start != -1 and len(lines) < shown:
        lines.append(content.count("\n", 0, start) + 1)
        start = content.find(old, start + len(old))
    listed = ", ".join(str(line) for line in lines)
    return f"lines {listed}" + (f" and {count - shown} more" if count > shown else "")


def find_closest_lines(
    old_string: str,
    content: str,
    context_lines: int = 2,
    max_results: int = 3,
) -> str:
    """查找与 old_string 最相似的行，用于 "did you mean?" 反馈。

    参数:
        old_string: 原始查找文本。
        content: 源文件内容。
        context_lines: 上下文行数。
        max_results: 最多返回的结果数。

    返回:
        格式化的最近匹配片段；无可用时返回空字符串。

    异常:
        无。

    副作用:
        无。
    """

    if not old_string or not content:
        return ""

    # 按 ``\n`` 切，与 ``FileLines`` 同一切法：``splitlines`` 还会在 ``\f``、``\u2028`` 等处断行，
    # 提示里的行号就和 ``read_file`` 对不上了。
    old_lines = _lines_of(old_string)
    content_lines = _lines_of(content)

    if not old_lines or not content_lines:
        return ""

    anchor = old_lines[0].strip()
    if not anchor:
        candidates = [line.strip() for line in old_lines if line.strip()]
        if not candidates:
            return ""
        anchor = candidates[0]

    scored: list[tuple[float, int]] = []
    for i, line in enumerate(content_lines):
        stripped = line.strip()
        if not stripped:
            continue
        ratio = SequenceMatcher(None, anchor, stripped).ratio()
        if ratio > 0.3:
            scored.append((ratio, i))

    if not scored:
        return ""

    scored.sort(key=lambda x: -x[0])
    top = scored[:max_results]

    parts: list[str] = []
    seen_ranges: set[tuple[int, int]] = set()
    for _, line_idx in top:
        start = max(0, line_idx - context_lines)
        end = min(len(content_lines), line_idx + len(old_lines) + context_lines)
        key = (start, end)
        if key in seen_ranges:
            continue
        seen_ranges.add(key)
        snippet = "\n".join(
            render_line(start + j + 1, content_lines[start + j]) for j in range(end - start)
        )
        parts.append(snippet)

    if not parts:
        return ""

    return "\n---\n".join(parts)


def _lines_of(text: str) -> list[str]:
    """按 ``\n`` 切成行；末尾的换行不另起空行（与 ``FileLines`` 一致）。"""

    lines = text.split("\n")
    if lines[-1] == "":
        lines.pop()
    return lines


def _indentation_mismatch(old: str, content: str) -> str:
    """``old`` 逐行去掉行首空白后能在文件里对上时，说清差在哪一行、差了什么，并给出原文；对不上返回空串。

    只比较整行：``old`` 末尾的换行留下的空行不参与。全是空白的 ``old`` 不诊断（哪里都对得上）。
    """

    old_lines = old.split("\n")
    if old_lines and old_lines[-1] == "":
        old_lines.pop()
    if not any(line.strip() for line in old_lines):
        return ""
    stripped = [line.lstrip(" \t") for line in old_lines]
    content_lines = content.split("\n")
    span = len(old_lines)
    starts = [
        start
        for start in range(len(content_lines) - span + 1)
        if all(content_lines[start + k].lstrip(" \t") == stripped[k] for k in range(span))
    ]
    if not starts:
        return ""
    start = starts[0]
    differing = next((k for k in range(span) if content_lines[start + k] != old_lines[k]), None)
    if differing is None:
        # 逐行都相同却整体没命中：差在 ``old`` 末尾的换行（文件末行没有换行），不是缩进。
        return ""
    file_line = content_lines[start + differing]
    where = f"lines {start + 1}-{start + span}" if span > 1 else f"line {start + 1}"
    if len(starts) > 1:
        where += f" (and {len(starts) - 1} other place(s))"
    original = "\n".join(render_line(start + k + 1, content_lines[start + k]) for k in range(span))
    verb = "match" if span > 1 else "matches"
    return (
        f"{where} {verb} once leading whitespace is ignored: line {start + differing + 1} starts with "
        f"{_describe_indent(file_line)} in the file, "
        f"your text has {_describe_indent(old_lines[differing])}. "
        f"Copy the indentation exactly as below (the text after →):\n{original}"
    )


def _describe_indent(line: str) -> str:
    indent = line[: len(line) - len(line.lstrip(" \t"))]
    if not indent:
        return "no indentation"
    if set(indent) == {" "}:
        return f"{len(indent)} space" + ("s" if len(indent) > 1 else "")
    if set(indent) == {"\t"}:
        return f"{len(indent)} tab" + ("s" if len(indent) > 1 else "")
    return repr(indent)
