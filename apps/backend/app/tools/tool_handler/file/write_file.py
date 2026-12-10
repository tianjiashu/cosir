"""write_file 工具实现。

本模块只承载 write_file 这一个工具。覆盖已有文件时新内容换成原文件的格式（编码、BOM、出现最多的
行终止符，见 ``FileLines.conformed``），新建文件按模型给的原样写成 UTF-8，经
``atomic_write_bytes`` 原子写；落盘前做行号污染门禁（拒绝把 read_file 的带行号输出回写）；
覆盖已有文件前要求本 Session 看过它且之后没被改过，
成功后返回文件变更展示数据。落盘后的语法检查只在发现问题时通过
success content 提供简短警告，不改变写入成功状态。

设计边界：
- 路径安全委托 ``app.tools.file_system.path_resolver.PathResolver``，不内联路径规则。
- 执行逻辑只提供文件修改前后的事实元数据；diff 展示投影由 ``file_change_display`` 收口。
- 语法检查委托 ``guard.syntax_check``（多语言单一来源），不内联校验。
"""

import os
from typing import Literal

from app.common.atomic_write import atomic_write_bytes
from app.core.tool.results.tool_cancelled import tool_cancelled
from app.core.tool.results.tool_error import (
    os_error_message,
    tool_error,
)
from app.core.tool.results.tool_success import tool_success
from app.core.tool.schemas import (
    TOOL_WRITE_FILE,
    ToolDefinition,
    ToolExecutionContext,
    ToolObservation,
)
from app.core.tool.schemas.tool_grouping import TOOL_GROUP_FILE_EDIT
from app.core.tool.tool_base import HandlerBase
from app.core.workflow.cancel.run_cancellation_registry import cancellation_registry
from app.tools.display.file_change_display import (
    build_file_change_display_data,
)
from app.tools.file_system.facts.file_facts import FileFacts
from app.tools.file_system.facts.file_mutation import FileMutation
from app.tools.file_system.facts.file_version import FileVersion
from app.tools.file_system.file_lines import FileLines, NotTextFile, UnwritableText
from app.tools.file_system.path_resolver import PathResolver
from app.tools.file_system.write_attribution import write_attribution
from app.tools.file_system.write_policy import WriteRefused, WriteTarget, file_write_policy
from app.tools.tool_handler.file.file_edit.file_diff import FileDiffResult
from app.tools.tool_handler.file.file_edit.syntax_check import (
    check_source_syntax,
    format_syntax_reason,
)
from app.tools.tool_handler.file.numbered_line import looks_line_numbered
from app.tools.tool_models.write_file_args import WriteFileArgs


class WriteFileTool(HandlerBase):
    """把文本内容原子写入项目内文件的工具类。

    参数:
        无。

    返回:
        ``WriteFileTool`` 实例。

    异常:
        初始化阶段不主动抛出业务异常。

    副作用:
        仅保存项目根与解析器；不读取、不写入文件。
    """

    name = TOOL_WRITE_FILE
    # 照搬 Claude Code 的 Write 工具，只改 cosir 不同之处（工作区、read_file / edit_file 的名字）。
    description = (
        "Writes a file in the workspace, overwriting it if one exists.\n"
        "\n"
        "When to use: creating a new file, or fully replacing one whose current contents you've fully read. "
        "Overwriting an existing file you haven't read will fail. For partial "
        "changes, use edit_file instead."
    )
    args_model = WriteFileArgs
    group = TOOL_GROUP_FILE_EDIT

    def __init__(self) -> None:
        """初始化 write_file 工具实例。

        参数:
            无。

        返回:
            无。

        异常:
            无。
        """

    def execute(
        self,
        path: str,
        content: str,
        execution_context: ToolExecutionContext,
    ) -> ToolObservation:
        """把内容原子写入项目内文件，并返回结构化观察结果。

        参数:
            path: 待写入的文件路径（相对项目根）。
            content: 待写入的内容。
            execution_context: 本次执行的运行时边界（会话 / 工作区 / 根路径）；
                由执行链在执行期强制注入，handler 契约必须接受此 kwarg。
                相对路径按其 ``workspace_root`` 解析，写入边界也是它（另可写本会话临时目录）。

        返回:
            ``ToolObservation``；成功时 content 为空，除非语法检查发现问题并返回
            简短警告；
            失败时 status 为 error，``error`` 描述事实，``reason`` 提供下一步动作。

        异常:
            不主动向上抛出；路径/设备/行号/写入错误都被转换为结构化观察。

        副作用:
            可能创建父目录并原子写入目标文件。
        """
        resolver = PathResolver(
            execution_context.workspace_root,
            execution_context.scratch_dir,
        )
        resolved, error = resolver.resolve_for_write(path)
        if resolved is None:
            return tool_error(
                self.name,
                f"could not write the file: {error}.",
            )
        if looks_line_numbered(content):
            return tool_error(
                self.name,
                "content appears to be line-numbered read_file output. "
                "Remove the 'N→' display prefixes and provide the raw file content.",
            )
        # 一次 stat 定「覆盖还是新建」；权限等其他原因如实交给模型（``Path.exists`` 会把它们抛成工具崩溃）。
        try:
            os.stat(resolved)
            existed = True
        except FileNotFoundError:
            existed = False
        except OSError as exc:
            return tool_error(
                self.name, os_error_message(exc, "write the file")
            )
        existing: FileLines | None = None
        before = FileVersion.of(resolved)
        # 写入结果（新建 / 修改）给 FileMutation；写入意图（整体替换 / 新建）给写前检查：覆盖已有
        # 文件要求模型读过全文，两者取值不同步，不能互相代入。
        action: Literal["create", "modify"] = "modify" if existed else "create"
        target = WriteTarget(resolved, "replace" if existed else "create", before)
        try:
            with file_write_policy.reserve(target, execution_context):
                if existed:
                    # 原文只取格式与展示用的修改前内容，不拼进新文件。不是文本就没有格式可跟随，按新建写；检查之后
                    # 才被终端等换掉的，由 confirm_read 按版本拒绝。
                    try:
                        existing = FileLines.read(resolved)
                        read_version = existing.version
                    except NotTextFile as exc:
                        read_version = exc.version
                    file_write_policy.confirm_read(target, read_version, execution_context)
                new_lines = existing.conformed(content) if existing else FileLines.from_text(content)
                if cancellation_registry.is_cancelled(execution_context.session_id):
                    return tool_cancelled(tool_name=self.name)
                atomic_write_bytes(
                    resolved, new_lines.source, containment_root=resolver.write_containment(resolved)
                )
                written = FileFacts(
                    mutations=(
                        FileMutation(
                            path=str(resolved),
                            operation=action,
                            before=before,
                            after=FileVersion.of(resolved),
                            whole=True,
                        ),
                    )
                )
                write_attribution.record(execution_context.session_id, written)
                facts = written.as_result(execution_context)
        except WriteRefused as exc:
            return tool_error(self.name, str(exc))
        except UnwritableText as exc:
            return tool_error(self.name, f"could not write {path}: {exc.for_model()}")
        except OSError as exc:
            return tool_error(
                self.name, os_error_message(exc, "write the file")
            )

        status = "modified" if existed else "added"
        snapshot = FileDiffResult(
            path=path,
            resolved=resolved,
            status=status,
            before=existing.text if existing else "",
            after=new_lines.text,
        )
        display_data = build_file_change_display_data([snapshot], execution_context)

        # 语法检查是模型侧诊断，不改变文件写入成功的 UI 状态；前端只看到统一文件 Diff。
        result = check_source_syntax(str(resolved), new_lines.text)
        if result.has_error:
            return tool_success(
                tool_name=self.name,
                content=("success\nsyntax warning:\n" + format_syntax_reason(result)),
                display_data=display_data,
                facts=facts,
            )

        return tool_success(
            tool_name=self.name,
            content=None,
            display_data=display_data,
            facts=facts,
        )

    def to_definition(self) -> ToolDefinition:
        """把工具实例转换成 ``ToolDefinition``。

        参数:
            无。

        返回:
            可直接注册到 ``ToolRegistry`` 的工具定义（含 display 展示元数据）。

        异常:
            无。

        副作用:
            无。
        """

        return ToolDefinition(
            name=self.name,
            group=self.group,
            description=self.description,
            handler=self.execute,
            args_model=self.args_model,
        )


def build_write_file_definition() -> ToolDefinition:
    """构造 write_file 工具定义。

    参数:
        无。

    返回:
        ``ToolDefinition``，供 ``ToolRegistry`` 注册。

    异常:
        无。

    副作用:
        创建 ``WriteFileTool`` 实例和定义对象，不执行文件写入。
    """

    return WriteFileTool().to_definition()
