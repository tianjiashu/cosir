"""用户输入的起始标签、图片清单与展示绑定遵守渲染契约。"""

import re

from app.core.workflow.message_queue.session_message import RunLaunch, UserInputBody
from app.models.message_context.message_metadata.user_message_metadata import (
    InputImage,
    UserInputPresentation,
)


def _user_input(text: str, *images: InputImage) -> UserInputBody:
    return UserInputBody(
        text=text,
        launch=RunLaunch(model_config_id="test/m1"),
        presentation=UserInputPresentation(text=text, images=list(images)),
    )


def _tagged_text(body: UserInputBody) -> str:
    """渲染时包装出来的文本块（有图时在 content 列表的第一段）。"""

    content = body.render()[0]["content"]
    if isinstance(content, str):
        return content
    text_part = content[0]
    assert text_part["type"] == "text"
    return text_part["text"]


def test_user_input_preserves_the_original_text() -> None:
    original = "  第一行\n比较 a > b\n"
    _, _, payload = _tagged_text(_user_input(original)).partition(">")
    assert payload.removesuffix("</user_input>") == original


# 目的：模型拿到的是原图路径与原尺寸（裁剪坐标用它），不是给请求用的视图文件名。
def test_user_input_lists_each_original_with_its_size_on_its_own_line() -> None:
    a = InputImage(name=f"{'a' * 64}.png", source="/orig/a.png", width=5120, height=2880)
    b = InputImage(name=f"{'b' * 64}.jpeg", source="/lib/b.jpeg", width=40, height=30)
    message = _user_input("看图", a, b).render()[0]
    _, _, payload = _tagged_text(_user_input("看图", a, b)).partition(">")
    assert payload.removesuffix("</user_input>").splitlines()[1:] == [
        "image_paths:",
        "- /orig/a.png (5120x2880)",
        "- /lib/b.jpeg (40x30)",
    ]
    assert [part["image_url"]["url"] for part in message["content"][1:]] == [
        f"cosir-attachment://{a.name}",
        f"cosir-attachment://{b.name}",
    ]


def test_user_input_without_images_has_no_image_paths_field() -> None:
    assert "image_paths:" not in _tagged_text(_user_input("hi"))


def test_output_layer_hint_is_in_the_opening_tag() -> None:
    opening, _, payload = _tagged_text(_user_input("hi")).partition(">")
    assert opening.startswith("<user_input ")
    assert re.search(r' hint="[^"]*\boutput_layer\b[^"]*"', opening)
    assert "output_layer" not in payload


def test_user_input_with_images_only_still_carries_its_tag() -> None:
    image = InputImage(name=f"{'a' * 64}.png", source="/a.png", width=4, height=3)
    message, _ = _user_input("", image).render()
    text_part, image_part = message["content"]
    assert text_part["type"] == "text"
    assert text_part["text"].startswith("<user_input ")
    assert text_part["text"].endswith("</user_input>")
    assert image_part["type"] == "image_url"
