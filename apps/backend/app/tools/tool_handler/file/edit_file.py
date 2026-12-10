"""edit_file：在已有文件里做原文替换。

修改前校验模型已读版本；在模型看到的文本上定位、在磁盘字节上替换（``FileLines``），编码跟随原文件，命中范围以外的
字节（各行原来的终止符、BOM、坏字节）一个不动，再原子写入。结果携带确定的变更事实与展示 diff。
"""

from app.common.atomic_write import atomic_write_bytes
from app.core.tool.results.tool_cancelled import tool_cancelled
from app.core.tool.results.tool_error import os_error_message, tool_error
from app.core.tool.results.tool_success import tool_success
from app.core.tool.schemas import (
    TOOL_EDIT_FILE,
    ToolDefinition,
    ToolExecutionContext,
    ToolObservation,
)
from app.core.tool.schemas.tool_grouping import TOOL_GROUP_FILE_EDIT
from app.core.tool.tool_base import HandlerBase
from app.core.workflow.cancel.run_cancellation_registry import cancellation_registry
from app.tools.display.file_change_display import build_file_change_display_data
from app.tools.file_system.facts.file_facts import FileFacts
from app.tools.file_system.facts.file_mutation import FileMutation
from app.tools.file_system.facts.file_version import FileVersion
from app.tools.file_system.file_lines import (
    FileLines,
    MergedLineBreaks,
    NotTextFile,
    UnwritableText,
)
from app.tools.file_system.path_resolver import PathResolver
from app.tools.file_system.write_attribution import write_attribution
from app.tools.file_system.write_policy import WriteRefused, WriteTarget, file_write_policy
from app.tools.tool_handler.file.file_edit.file_diff import FileDiffResult
from app.tools.tool_handler.file.file_edit.syntax_check import (
    check_source_syntax,
    format_syntax_reason,
)
from app.tools.tool_handler.file.file_edit.text_match import TextMatchError, locate_exact
from app.tools.tool_handler.file.numbered_line import looks_line_numbered
from app.tools.tool_models.edit_file_args import EditFileArgs

EDIT_FILE_DESCRIPTION = (
    "Read the current file before calling this tool. Performs exact string replacement.\n"
    "\n"
    "- `old_string` must match the file exactly, including indentation, and be unique — the edit "
    "fails otherwise. In read_file output the text after `→` is the line exactly as it is "
    "in the file.\n"
    "- `replace_all: true` replaces every occurrence instead."
)


class EditFileTool(HandlerBase):
    name = TOOL_EDIT_FILE
    description = EDIT_FILE_DESCRIPTION
    args_model = EditFileArgs
    group = TOOL_GROUP_FILE_EDIT

    def execute(
        self,
        execution_context: ToolExecutionContext,
        path: str,
        old_string: str,
        new_string: str,
        replace_all: bool = False,
    ) -> ToolObservation:
        """替换并原子回写；所有失败都收口为错误观察，不向上抛。相对路径按工作区根解析，写入边界也是它。"""

        if not old_string:
            return tool_error(
                self.name,
                "old_string is empty. Provide the exact text to replace.",
            )
        if old_string == new_string:
            return tool_error(
                self.name,
                "old_string and new_string are identical, no changes would be made. "
                "Provide a different new_string, or skip the call if no change is needed.",
            )
        resolver = PathResolver(
            execution_context.workspace_root,
            execution_context.scratch_dir,
        )
        resolved, error = resolver.resolve_for_write(path)
        if resolved is None:
            return tool_error(
                self.name, f"could not edit the file: {error}."
            )
        before = FileVersion.of(resolved)
        target = WriteTarget(resolved, "modify", before)
        try:
            with file_write_policy.reserve(target, execution_context):
                current = FileLines.read(resolved)
                file_write_policy.confirm_read(target, current.version, execution_context)
                spans = locate_exact(current.text, old_string, replace_all=replace_all)
                edited = current.replaced(spans, new_string)
                # 查模型写的 new_string，不查替换后的整个文件：大文件里换几行，污染占比永远到不了阈值。
                if looks_line_numbered(new_string):
                    return tool_error(
                        self.name,
                        "new_string appears to contain read_file line prefixes. Remove the 'N→' "
                        "display prefixes and keep only the text after →.",
                    )
                if cancellation_registry.is_cancelled(execution_context.session_id):
                    return tool_cancelled(tool_name=self.name)
                atomic_write_bytes(
                    resolved, edited.source, containment_root=resolver.write_containment(resolved)
                )
                written = FileFacts(
                    mutations=(
                        FileMutation(
                            path=str(resolved),
                            operation="modify",
                            before=before,
                            after=FileVersion.of(resolved),
                        ),
                    )
                )
                write_attribution.record(execution_context.session_id, written)
                facts = written.as_result(execution_context)
        except WriteRefused as exc:
            return tool_error(self.name, str(exc))
        except MergedLineBreaks:
            return tool_error(
                self.name,
                f"could not edit {path}: a bare carriage return line break next to this spot would merge "
                "with the following line break, losing a line. Include the adjacent line in old_string and "
                "new_string so its line break is replaced too.",
            )
        except TextMatchError as exc:
            # 消息自带下一步且以可照抄的片段结尾，不能再往后追加文字（见 ``text_match``）。
            return tool_error(self.name, f"could not edit {path}: {exc}")
        except NotTextFile:
            return tool_error(self.name, f"could not edit {path}: it is not a text file.")
        except UnwritableText as exc:
            return tool_error(self.name, f"could not edit {path}: {exc.for_model()}")
        except OSError as exc:
            return tool_error(self.name, os_error_message(exc, "edit the file"))
        display_data = build_file_change_display_data(
            [
                FileDiffResult(
                    path=path, resolved=resolved, status="modified", before=current.text, after=edited.text
                )
            ],
            execution_context,
        )
        result = check_source_syntax(str(resolved), edited.text)
        return tool_success(
            tool_name=self.name,
            content=("success\nsyntax warning:\n" + format_syntax_reason(result))
            if result.has_error
            else None,
            display_data=display_data,
            facts=facts,
        )

    def to_definition(self) -> ToolDefinition:
        return ToolDefinition(
            name=self.name,
            group=self.group,
            description=self.description,
            handler=self.execute,
            args_model=self.args_model,
        )


def build_edit_file_definition() -> ToolDefinition:
    return EditFileTool().to_definition()
