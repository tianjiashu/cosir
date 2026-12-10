"""文本编码识别（``TextEncoding``）与按它分段读取、查找。

用户不能手选编码，认错就是乱码或「无法预览」，没有别的补救：各语言的准确率在这里设底线，坏字节、切断的字符、很靠后才
出现的非英文都要打得开。换识别库或改候选时，先看这里。
"""

from __future__ import annotations

import io
import random
import threading
from pathlib import Path

import pytest

from app.common.text_encoding import TextEncoding
from app.service.file_browser.content.file_content import (
    FULL_TEXT_BYTES,
    inspect_file,
    read_text,
)
from app.service.file_browser.search.text_search import search_text

SENTENCES: dict[str, list[str]] = {
    "gb18030": [
        "产品说明书",
        "第三季度的投放复盘已经完成",
        "退款订单单独列在最后一个工作表",
        "请在重启之后再次检查网络连接",
        "初始化数据库连接池",
        "这个参数控制最大重试次数",
        "用户登录失败，原因未知",
        "价格、数量与金额保留两位小数",
        "配置文件不存在，使用默认值",
        "会议改到下周三下午三点",
    ],
    "big5hkscs": [
        "產品說明書",
        "第三季的投放檢討已經完成",
        "退款訂單單獨列在最後一個工作表",
        "請在重新啟動之後再次檢查網路連線",
        "初始化資料庫連線池",
        "這個參數控制最大重試次數",
        "使用者登入失敗，原因不明",
        "價格、數量與金額保留兩位小數",
        "設定檔不存在，使用預設值",
        "會議改到下週三下午三點",
    ],
    "cp932": [
        "製品の説明書です",
        "第三四半期の結果をまとめました",
        "返金の注文は最後のシートにあります",
        "再起動してからもう一度確認してください",
        "データベース接続を初期化する",
        "最大再試行回数を指定します",
        "ログインに失敗しました",
        "価格と数量は小数点以下二桁まで",
        "設定ファイルが見つかりません",
        "会議は来週の水曜日に変更されました",
    ],
    "cp949": [
        "제품 설명서입니다",
        "삼분기 결과를 정리했습니다",
        "환불 주문은 마지막 시트에 있습니다",
        "다시 시작한 후 네트워크를 확인하십시오",
        "데이터베이스 연결을 초기화합니다",
        "최대 재시도 횟수를 지정합니다",
        "로그인에 실패했습니다",
        "가격과 수량은 소수점 둘째 자리까지",
        "설정 파일을 찾을 수 없습니다",
        "회의가 다음 주 수요일로 변경되었습니다",
    ],
    "cp1252": [
        "Le café est fermé à Noël",
        "Où êtes-vous allés cet été ?",
        "Größe und Höhe überprüfen",
        "Für später speichern und schließen",
        "La configuración no está disponible",
        "El año próximo será más fácil",
        "Vérifiez la connexion réseau après le redémarrage",
        "Das Gerät konnte nicht geöffnet werden",
        "¿Desea guardar los cambios según la versión?",
        "Préférences générales de l’élève",
    ],
    "cp1251": [
        "Описание продукта",
        "Отчёт за третий квартал готов",
        "Возвраты указаны на последнем листе",
        "Проверьте сеть после перезагрузки",
        "Инициализация подключения к базе",
        "Максимальное число повторных попыток",
        "Не удалось войти в систему",
        "Цена и количество с двумя знаками",
        "Файл настроек не найден",
        "Встреча перенесена на среду",
    ],
}


def _detect(data: bytes) -> str | None:
    found = TextEncoding.detect(io.BytesIO(data))
    return found.codec if found else None


def _read_all(path: Path) -> str:
    version = inspect_file(path, path.name).version
    parts, offset = [], 0
    while True:
        page = read_text(path, offset, version)
        parts.append(page.text)
        if page.next_offset is None:
            return "".join(parts)
        offset = page.next_offset


@pytest.mark.parametrize("codec", SENTENCES)
def test_single_short_sentence_is_recognised(codec: str) -> None:
    """最难的情形：整个文件只有一句话。允许每种语言认错一句。"""
    right = [text for text in SENTENCES[codec] if _detect(text.encode(codec)) == codec]
    assert len(right) >= 9, set(SENTENCES[codec]) - set(right)


@pytest.mark.parametrize("codec", SENTENCES)
@pytest.mark.parametrize("shape", ["csv", "code"])
def test_everyday_files_open_as_text(tmp_path: Path, codec: str, shape: str) -> None:
    """表格与带注释的代码：大部分是英文，只有少量本地文字。曾经中文 GBK 的 CSV 显示「这个文件不是文本」。"""
    lines = (
        ["id,name,amount", *(f"{i},{text},{i * 37}" for i, text in enumerate(SENTENCES[codec]))]
        if shape == "csv"
        else [
            f"def fn_{i}(value):\n    # {text}\n    return value"
            for i, text in enumerate(SENTENCES[codec])
        ]
    )
    content = "\n".join(lines)
    path = tmp_path / f"a.{shape}"
    path.write_bytes(content.encode(codec))
    assert inspect_file(path, path.name).kind != "binary"
    assert _read_all(path) == content


@pytest.mark.parametrize("codec", ["utf-8", *SENTENCES])
def test_a_few_bad_bytes_do_not_make_the_file_unreadable(tmp_path: Path, codec: str) -> None:
    """日志被截断、混进别的字节：其余内容照常显示，坏的地方显示替换字符。"""
    rows = SENTENCES.get(codec, SENTENCES["gb18030"]) * 20
    data = [row.encode(codec) for row in rows]
    data[7] = b"\xff" + data[7]
    path = tmp_path / "a.log"
    path.write_bytes(b"\n".join(data))
    assert inspect_file(path, path.name).kind == "text"
    shown = _read_all(path).split("\n")
    assert [row for index, row in enumerate(shown) if index != 7] == [
        row for index, row in enumerate(rows) if index != 7
    ]


@pytest.mark.parametrize("codec", ["utf-8", *SENTENCES])
def test_sample_ending_inside_a_character(codec: str) -> None:
    """样本固定取 64 KB，可能正好切开一个字符；四种切法都要认得出。"""
    data = ("\n".join(SENTENCES.get(codec, SENTENCES["gb18030"])) + "\n").encode(codec) * 400
    assert len(data) > 70_000
    for shift in range(4):
        assert _detect(b"a" * shift + data) == codec


@pytest.mark.parametrize("codec", SENTENCES)
def test_logs_that_are_mostly_english_and_repetitive(codec: str) -> None:
    """日志多是英文和重复的行，本地文字占比很低，还带颜色控制符。整段识别会把中文日志猜成俄文。"""
    words = SENTENCES[codec][1:4]
    log = "".join(
        f"2026-12-10 12:{i % 60:02}:01 \x1b[31mERROR\x1b[0m [module.name] id={i * 97} {words[i % 3]} cost={i}ms\n"
        for i in range(300)
    )
    assert _detect(log.encode(codec)) == codec
    assert _detect(f"{words[0]}: timeout\n".encode(codec) * 900) == codec


def test_a_trailing_legacy_letter_is_not_a_cut_utf8_character() -> None:
    """``é`` 的西欧编码正好是 UTF-8 三字节字符的开头；它在文件结尾时不能当成被切开的 UTF-8。"""
    assert _detect("Terminé".encode("cp1252")) == "cp1252"


def test_text_after_a_long_ascii_start_is_still_recognised(tmp_path: Path) -> None:
    """前面几 MB 都是英文、后面才有中文的日志。只看开头会当成 UTF-8，读到后面全是坏字节。"""
    path = tmp_path / "late.log"
    content = "INFO started ok\n" * 200_000 + "\n".join(SENTENCES["gb18030"])
    path.write_bytes(content.encode("gb18030"))
    assert _read_all(path) == content


@pytest.mark.parametrize("codec", ["utf-8-sig", "utf-16", "utf-32", "utf-16-le", "utf-16-be"])
def test_marked_and_unmarked_unicode(tmp_path: Path, codec: str) -> None:
    content = "\n".join(SENTENCES["gb18030"] + SENTENCES["cp1252"])
    path = tmp_path / "a.txt"
    path.write_bytes(content.encode(codec))
    assert _read_all(path) == content


def test_binary_is_not_mistaken_for_text() -> None:
    rng = random.Random(5)  # noqa: S311 - 只要可复现的字节，不涉及安全
    for size in (64, 300, 5_000, 70_000):
        for low in (0, 1):  # 含与不含 NUL
            data = bytes(rng.randrange(low, 256) for _ in range(size))
            assert _detect(data) is None, (size, low)


def test_viewing_a_binary_as_text_shows_something(tmp_path: Path) -> None:
    """「以文本方式查看」不报错：显示替换字符。"""
    path = tmp_path / "a.bin"
    path.write_bytes(bytes(range(256)) * 8)
    assert inspect_file(path, path.name).kind == "binary"
    assert "abc" in _read_all(path)


@pytest.mark.parametrize("codec", ["utf-8", "utf-8-sig", "gb18030", "utf-16"])
def test_search_offsets_stay_exact_around_bad_bytes(tmp_path: Path, codec: str) -> None:
    """命中位置是字节位置，坏字节前后都不能偏：点结果要从那里读起。"""
    good = "\n".join(SENTENCES["gb18030"]).encode(codec)
    needle = "目标needle".encode(codec.removesuffix("-sig") if codec != "utf-16" else "utf-16-le")
    newline = "\n".encode("utf-16-le" if codec == "utf-16" else "utf-8")
    broken = b"\x00\xdc" if codec == "utf-16" else b"\xff"
    filler = "第三季度的投放复盘已经完成".encode(
        "utf-16-le" if codec == "utf-16" else codec.removesuffix("-sig")
    )
    data = (
        good
        + newline
        + broken
        + newline
        + (filler + newline) * (FULL_TEXT_BYTES // len(filler))
        + needle
    )
    path = tmp_path / "a.txt"
    path.write_bytes(data)
    version = inspect_file(path, path.name).version
    [offset] = [
        match["offset"]
        for batch in search_text(path, "目标needle", version, threading.Event())
        for match in batch["matches"]
    ]
    assert offset == data.index(needle)
    assert read_text(path, offset, version).text == "目标needle"
