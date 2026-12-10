"""一条用户输入的图片张数上限：后端按这条输入实际带的图片裁决，前端的入口提示只是提前告知。"""

from __future__ import annotations

from io import BytesIO

import pytest
from PIL import Image
from starlette.datastructures import UploadFile

from app.common.config.constant import Constant
from app.service.attachment.attachment_service import AttachmentService
from app.service.attachment.image_normalizer import ImageNormalizationError


def test_each_input_is_limited_by_its_own_image_count() -> None:
    """正好达到上限可以通过、多一张整条拒绝；拒绝与之前的输入都不影响下一条。"""

    stream = BytesIO()
    Image.new("RGB", (4, 3), (20, 40, 60)).save(stream, format="PNG")
    stream.seek(0)
    service = AttachmentService()
    asset_id = service.upload(UploadFile(file=stream, filename="image.png")).asset_id
    limit = Constant.Attachment.MAX_IMAGES_PER_INPUT

    assert len(service.resolve_input_images([asset_id] * limit)) == limit
    with pytest.raises(ImageNormalizationError) as rejected:
        service.resolve_input_images([asset_id] * (limit + 1))
    assert rejected.value.code == "ATTACHMENT_TOO_MANY_IMAGES"
    assert len(service.resolve_input_images([asset_id] * limit)) == limit
