"""文件工具按文件自己的编码读、搜、改、覆盖写；规则落点是 ``FileLines`` 与 ``TextEncoding``。

曾经只认 UTF-8：旧编码的文件读不了、改不了，搜索悄悄跳过还说成二进制。写回有两种弄坏文件的方式，这里逐字节守着：
整篇重新编码会改到没碰过的行（日文编码里几百个字符有两种写法，坏字节也回不去）；存不下的字被换成问号。
"""

from __future__ import annotations

import random
from pathlib import Path

import pytest

from app.core.tool.schemas import ToolExecutionContext, ToolObservation
from app.tools.file_system.file_lines import FileLines, NotTextFile, UnwritableText
from app.tools.file_system.reads_in_output import OutputSegment, ReadsInOutput
from app.tools.tool_handler.file.edit_file import EditFileTool
from app.tools.tool_handler.file.read_file import ReadFileTool
from app.tools.tool_handler.file.search_content import SearchContentTool
from app.tools.tool_handler.file.write_file import WriteFileTool
from tests.file_knowledge_support import with_workspace_reads

TEXTS = {
    "gb18030": "第三季度的投放复盘\n退款订单单独列在最后\n目标行\n请检查网络连接\n",
    "big5hkscs": "第三季的投放檢討\n退款訂單單獨列在最後\n目標行\n請檢查網路連線\n",
    "cp932": "第三四半期の結果です\n返金の注文は最後のシート\n目標の行\nネットワークを確認\n",
    "cp949": "삼분기 결과를 정리했습니다\n환불 주문은 마지막에 있습니다\n목표 행\n네트워크를 확인하십시오\n",
    "cp1252": "Le café est fermé à Noël\nOù êtes-vous allés cet été\nligne à changer\nVérifiez le réseau\n",
    "cp1251": "Отчёт за третий квартал\nВозвраты на последнем листе\nцелевая строка\nПроверьте сеть\n",
    "utf-16": "第三季度的投放复盘\nsecond line\n目标行\nlast line\n",
}


def _ctx(root: Path) -> ToolExecutionContext:
    return with_workspace_reads(
        ToolExecutionContext(
            session_id=1,
            workspace_id=1,
            workspace_root=root,
            step_id="s",
            run_id=1,
            turn=1,
            tool_call_id="c",
        )
    )


def _read(root: Path, path: str) -> ToolObservation:
    return ReadFileTool().execute(path, _ctx(root))


def _edit(root: Path, old: str, new: str) -> ToolObservation:
    return EditFileTool().execute(
        execution_context=_ctx(root), path="f.txt", old_string=old, new_string=new
    )


def _write(root: Path, content: str) -> ToolObservation:
    return WriteFileTool().execute(path="f.txt", content=content, execution_context=_ctx(root))


@pytest.mark.parametrize("codec", TEXTS)
def test_read_search_and_edit_use_the_files_own_encoding(tmp_path: Path, codec: str) -> None:
    text = TEXTS[codec].replace("\n", "\r\n")
    target = tmp_path / "f.txt"
    target.write_bytes(text.encode(codec))
    lines = TEXTS[codec].splitlines()

    read = _read(tmp_path, "f.txt")
    assert read.status == "success", read.content
    assert all(line in read.content for line in lines)
    assert f"[lines 1-4 of 4, {'utf-16-le' if codec == 'utf-16' else codec}]" in read.content

    found = SearchContentTool().execute(
        pattern=lines[2], path=".", execution_context=_ctx(tmp_path)
    )
    assert f"{lines[2]}" in found.content and "No matches" not in found.content

    edited = _edit(tmp_path, lines[2], f"{lines[0]}\nnew")
    assert edited.status == "success", edited.content
    assert target.read_bytes() == text.replace(lines[2], f"{lines[0]}\r\nnew").encode(codec)


def test_utf8_reads_do_not_mention_the_encoding(tmp_path: Path) -> None:
    (tmp_path / "f.txt").write_text("中文\n", encoding="utf-8-sig")
    assert "[lines 1-1 of 1]\n" in _read(tmp_path, "f.txt").content


def test_lines_the_edit_does_not_touch_keep_their_bytes(tmp_path: Path) -> None:
    """日文编码里 ``≒`` 有 87 90 与 81 E0 两种写法，重新编码只会写出后一种；坏字节同理。"""
    before = (
        "第三四半期の結果です\n記号".encode("cp932")
        + b"\x87\x90\n"
        + "壊れた".encode("cp932")
        + b"\xff\n"
    )
    after = "\nネットワークを確認してください\n".encode("cp932")
    target = tmp_path / "f.txt"
    target.write_bytes(before + "変更前".encode("cp932") + after)

    edited = _edit(tmp_path, "変更前", "変更後")

    assert edited.status == "success", edited.content
    assert target.read_bytes() == before + "変更後".encode("cp932") + after


def test_a_damaged_utf8_file_can_be_read_and_edited_around_the_damage(tmp_path: Path) -> None:
    good = "用户登录成功\n".encode() * 5
    target = tmp_path / "f.txt"
    target.write_bytes(good + b"\xe7\x94\n" + "状态：失败\n".encode())

    assert "\N{REPLACEMENT CHARACTER}" in _read(tmp_path, "f.txt").content
    edited = _edit(tmp_path, "失败", "成功")

    assert edited.status == "success", edited.content
    assert target.read_bytes() == good + b"\xe7\x94\n" + "状态：成功\n".encode()


def test_characters_the_encoding_cannot_store_are_refused_without_touching_the_file(
    tmp_path: Path,
) -> None:
    original = TEXTS["big5hkscs"].encode("big5hkscs")
    target = tmp_path / "f.txt"
    target.write_bytes(original)

    for refused in (_edit(tmp_path, "目標行", "目標行 ✓"), _write(tmp_path, "全部換掉 ✓\n")):
        assert refused.status == "error"
        assert "big5hkscs" in refused.content and "✓" in refused.content
        assert "only if the user agrees" in refused.content
        assert target.read_bytes() == original


def test_overwriting_follows_the_encoding_and_new_files_are_utf8(tmp_path: Path) -> None:
    target = tmp_path / "f.txt"
    target.write_bytes(TEXTS["gb18030"].replace("\n", "\r\n").encode("gb18030"))
    assert _write(tmp_path, "全新的内容\n第二行\n").status == "success"
    assert target.read_bytes() == "全新的内容\r\n第二行\r\n".encode("gb18030")

    target.unlink()
    assert _write(tmp_path, "新建 ✓\n").status == "success"
    assert target.read_bytes() == "新建 ✓\n".encode()


def test_binary_files_are_still_refused(tmp_path: Path) -> None:
    (tmp_path / "f.txt").write_bytes(b"\x00\x01\x02binary" * 50)
    assert "Binary file cannot be displayed" in _read(tmp_path, "f.txt").content
    assert _edit(tmp_path, "binary", "x").status == "error"
    with pytest.raises(NotTextFile):
        FileLines.read(tmp_path / "f.txt")


def test_a_legacy_file_printed_in_the_terminal_counts_as_read(tmp_path: Path) -> None:
    """终端把 GBK 输出解成文字后，和按 GBK 读出的文件逐行相同，``cat`` 过就能接着改。"""
    (tmp_path / "f.txt").write_bytes(TEXTS["gb18030"].encode("gb18030"))
    shown = OutputSegment(
        lines=tuple(TEXTS["gb18030"].splitlines()),
        complete=True,
        words=("cat", "f.txt"),
        cwd=tmp_path,
    )
    [read] = ReadsInOutput.find([shown], workspace_root=tmp_path)
    assert read.whole


@pytest.mark.parametrize("codec", TEXTS)
def test_random_edits_never_change_bytes_outside_the_match(tmp_path: Path, codec: str) -> None:
    """随机挑一段替换（文件里混着各种换行与坏字节）：前后字节原样，或者明确拒绝。"""
    rng = random.Random(codec)  # noqa: S311 - 只要可复现
    data = bytearray()
    for _ in range(12):
        for line in TEXTS[codec].splitlines():
            data += (line + rng.choice(["\n", "\r\n"])).encode(
                "utf-16-le" if codec == "utf-16" else codec
            )
    if codec != "utf-16":
        data[40:40] = b"\xff\n"
    target = tmp_path / "f.txt"
    target.write_bytes(bytes(data) if codec != "utf-16" else b"\xff\xfe" + bytes(data))
    lines = FileLines.read(target)
    done = 0
    for _ in range(200):
        start = rng.randrange(len(lines.text))
        end = rng.randrange(start, min(len(lines.text), start + 12) + 1)
        try:
            edited = lines.replaced([(start, end)], "XYZ")
        except UnwritableText:
            continue
        done += 1
        assert edited.text == lines.text[:start] + "XYZ" + lines.text[end:]
        marker = "XYZ".encode("utf-16-le" if codec == "utf-16" else codec)
        head, tail = edited.source.split(marker)
        assert lines.source.startswith(head) and lines.source.endswith(tail)
    assert done >= 190
