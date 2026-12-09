"""一次工具调用交出的文件事实：读到的版本与确认的写入，以及新建文件这一项产出。"""

from __future__ import annotations

import logging
from pathlib import Path, PurePosixPath

from pydantic import BaseModel, ConfigDict

from app.common.path.file_identity import RootDirectory
from app.core.tool.schemas import ToolExecutionContext
from app.models.deliverable_file import DeliveredFile
from app.models.message_context.message_metadata.tool_message_metadata import (
    FileFactsPayload,
    ToolResultFacts,
)
from app.tools.file_system.delivered_file_observation import observe_delivered
from app.tools.file_system.facts.file_mutation import FileMutation
from app.tools.file_system.facts.file_read import FileRead

log = logging.getLogger(__name__)


class FileFacts(BaseModel):
    """文件工具交出、随结果行落库的那部分事实；只有文件系统解读它（``FileKnowledge``）。

    core 只见它的 JSON 形态（``ToolResultFacts.file_facts``），存放、透传、随上下文继承与移出，不解析；
    所以形态的生产与解析都在本类（:meth:`as_result` / :meth:`of_payload`）。没读到、没写成文件时不交
    （``None``）。终端只交读取证据（输出逐字显示了文件当前行，见 ``reads_in_output``），不交写入事实。
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    reads: tuple[FileRead, ...] = ()
    mutations: tuple[FileMutation, ...] = ()

    def as_result(self, execution_context: ToolExecutionContext) -> ToolResultFacts:
        """包成交给 core 的结果事实；新建的文件在工作区内时另记为产出（``created_files``）。

        文件工具交出写入事实只经这里，所以「新建即产出」只在这一处判定，以后哪个工具能新建文件都自动接入。
        会话临时目录里的不算，即使工作区包含它（工作区是用户主目录时）。
        """

        created = self._created_files(execution_context)
        return ToolResultFacts(
            file_facts=self.model_dump(mode="json"), created_files=created or None
        )

    def _created_files(self, execution_context: ToolExecutionContext) -> tuple[DeliveredFile, ...]:
        """观察新建的文件。观察失败只少一项产出、记日志，不影响已经写成的文件与这次结果。"""

        paths = [Path(item.path) for item in self.mutations if item.operation == "create"]
        if not paths:
            return ()
        workspace = RootDirectory.at(execution_context.workspace_root)
        # 临时目录只在工作区包含它时才需要排除。按工作区内的相对路径判断，不要求临时目录已经存在：
        # 这里在写入成功之后执行，任何异常都会把已经写成的文件报成写入失败。
        scratch = workspace.relative(execution_context.scratch_dir)
        created: list[DeliveredFile] = []
        for path in paths:
            try:
                observed = observe_delivered(path, workspace, None)
                if (
                    isinstance(observed, DeliveredFile)
                    and observed.workspace_path is not None
                    and not (
                        scratch is not None
                        and PurePosixPath(observed.workspace_path).is_relative_to(scratch.as_posix())
                    )
                ):
                    created.append(observed)
            except (OSError, ValueError):
                log.warning(
                    "created_file_observe_failed",
                    exc_info=True,
                    extra={
                        "msg": "新建文件观察失败，不计入产出",
                        "data": {"session_id": execution_context.session_id, "path": str(path)},
                    },
                )
        return tuple(created)

    @classmethod
    def of_payload(cls, payload: FileFactsPayload) -> FileFacts:
        return cls.model_validate(payload)
