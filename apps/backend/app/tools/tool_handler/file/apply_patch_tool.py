"""把 Git 风格 unified diff 应用到工作区内已有的 UTF-8 文本文件。

本模块只承载 ``apply_patch`` 工具：diff 解析、路径与内容校验、补丁落盘由 ``file_edit``
各协作者完成，本模块负责编排、取消检查、写后语法检查与观察归一化。
"""

from app.common.config.logging.logger import log
from app.core.tool.results.tool_cancelled import tool_cancelled
from app.core.tool.results.tool_error import tool_error
from app.core.tool.results.tool_success import tool_success
from app.core.tool.schemas import (
    TOOL_APPLY_PATCH,
    ToolDefinition,
    ToolExecutionContext,
    ToolObservation,
)
from app.core.tool.schemas.tool_grouping import TOOL_GROUP_FILE_EDIT
from app.core.tool.tool_base import HandlerBase
from app.core.workflow.cancel.run_cancellation_registry import cancellation_registry
from app.models.message_context.message_metadata.tool_message_metadata import ToolResultFacts
from app.tools.display.file_change_display import (
    build_file_change_display_data,
)
from app.tools.file_system.facts.file_facts import FileFacts
from app.tools.file_system.path_resolver import PathResolver
from app.tools.file_system.write_attribution import write_attribution
from app.tools.file_system.write_policy import WriteRefused, file_write_policy
from app.tools.tool_handler.file.file_edit.patch_apply import (
    PatchApplyError,
    PatchProblem,
    apply_all_with_diff,
    prepare_patch,
)
from app.tools.tool_handler.file.file_edit.patch_diff import FileDiffResult
from app.tools.tool_handler.file.file_edit.patch_parser import (
    parse_git_unified_diff_detailed,
)
from app.tools.tool_handler.file.file_edit.syntax_check import SyntaxDiagnostic, check_source_syntax
from app.tools.tool_models.apply_patch_args import ApplyPatchArgs


class ApplyPatchTool(HandlerBase):
    """校验、应用 Git unified diff，并产出文件变更展示载荷。

    单一职责：把一次 ``apply_patch`` 调用编排为「解析 → 路径与内容校验 → 取消检查 → 落盘应用
    → 写后语法检查 → 观察归一化」。

    职责边界：
    - 负责：编排上述步骤，并把每条失败路径归一化为 :func:`tool_error`。
    - 不负责：diff 语法（``patch_parser``）、补丁算法（``patch_apply``）、路径边界
      （``PathResolver``）、展示载荷构造（``build_file_change_display_data``）。
    """

    name = TOOL_APPLY_PATCH
    description = (
        "Read every target file before applying a patch. "
        "Apply a Git-style unified diff to modify the contents of existing UTF-8 "
        "text files inside the active workspace. It only changes existing files: "
        "it cannot create, delete, or move files, so use 'write_file' to create or "
        "replace a whole file, and 'execute_terminal' to delete, move, or rename one. "
        "The 'patch' parameter holds the diff text; its description "
        "defines the accepted format. For a single local change, prefer edit_file."
    )
    args_model = ApplyPatchArgs
    group = TOOL_GROUP_FILE_EDIT

    def execute(
        self,
        execution_context: ToolExecutionContext,
        patch: str,
    ) -> ToolObservation:
        """完成格式、路径与内容校验后应用补丁 hunk。

        参数:
            execution_context: 本次执行的运行时边界；相对路径按 ``workspace_root`` 解析，
                全部目标须在 ``writable_root`` 内，``run_id`` 用于应用前的取消检查。
            patch: Git 风格 unified diff 文本；每个 section 只能修改一个已存在的文件。

        返回:
            成功为 ``status="success"``，携带 ``file-changes`` 展示载荷；写后语法检查发现问题
            时把诊断写入 ``content``。解析失败、校验失败、部分写入、应用失败均为
            ``status="error"``；应用前检出取消为 ``status="cancelled"``。

        异常:
            无：全部失败都归一化为 :func:`tool_error` 或 :func:`tool_cancelled`，不向上抛出。

        副作用:
            可能改写工作区内的目标文件；落盘前先查 ``cancellation_registry`` 的 run 级取消。
        """

        outcome = parse_git_unified_diff_detailed(patch)
        if outcome.count_repairs:
            log.warning(
                "apply_patch_hunk_counts_recomputed",
                extra={
                    "msg": "补丁 hunk 头计数与正文不符，已按正文重算",
                    "data": {"run_id": execution_context.run_id, "repairs": outcome.count_repairs},
                },
            )
        if outcome.error:
            return tool_error(
                tool_name=self.name,
                content=(
                    f"Not a valid Git unified diff: {outcome.error}. Send only the raw diff; to "
                    "create, delete, or move files use write_file or execute_terminal."
                ),
                status_hint="补丁格式错误",
            )
        operations = outcome.operations
        resolver = PathResolver(
            execution_context.workspace_root,
            execution_context.writable_root,
            execution_context.scratch_dir,
        )
        targets, validation_errors = prepare_patch(operations, resolver)
        if validation_errors:
            return tool_error(
                tool_name=self.name,
                content=self._validation_failure(validation_errors),
                status_hint="补丁校验失败",
            )
        if cancellation_registry.is_cancelled(execution_context.session_id):
            return tool_cancelled(tool_name=self.name)
        try:
            with file_write_policy.reserve(
                tuple(targets.values()), execution_context
            ):
                results = apply_all_with_diff(operations, resolver, targets)
        except WriteRefused as exc:
            return tool_error(self.name, str(exc), status_hint=exc.hint)
        except PatchApplyError as exc:
            if exc.applied:
                # 已写入的文件是真实发生的改动：随错误一起交给界面，调用行与汇总的增删数都算上它。
                return tool_error(
                    tool_name=self.name,
                    content=(
                        "unified diff application stopped after partial changes. "
                        "Inspect the changed files and generate a new unified diff from their "
                        "current contents; do not replay this diff unchanged."
                    ),
                    status_hint="部分已写入",
                    partial_display=build_file_change_display_data(exc.applied),
                    facts=self._mutation_facts(exc.applied, execution_context.session_id),
                )
            return tool_error(
                tool_name=self.name,
                content=(
                    f"unified diff apply failed: {exc}. "
                    "Re-read the affected files and generate a new unified diff for their current "
                    "contents before retrying."
                ),
                status_hint="补丁应用失败",
            )

        display_data = build_file_change_display_data(results)
        diagnostics: list[SyntaxDiagnostic] = []
        for result in results:
            resolved, error = resolver.resolve_for_write(result.path)
            if resolved is None or error:
                continue
            check = check_source_syntax(str(resolved), result.after)
            if check.has_error:
                diagnostics.extend(check.diagnostics)
        content = self._build_content(outcome.count_repairs, diagnostics)
        return tool_success(
            tool_name=self.name,
            content=content,
            display_data=display_data,
            facts=self._mutation_facts(results, execution_context.session_id),
        )

    @staticmethod
    def _validation_failure(problems: list[PatchProblem]) -> str:
        """逐条原因，再按原因所在给下一步：diff 对不上就改 diff，目标文件本身的问题改 diff 没用。"""
        lines = ["Patch not applied; no files were modified:"]
        lines.extend(f"- {problem.text}" for problem in problems)
        if any(not problem.in_target for problem in problems):
            lines.append("Re-read those files and send a new diff that matches their current contents.")
        if any(problem.in_target for problem in problems):
            lines.append(
                "A problem in the target file itself cannot be fixed by editing the diff: pick another "
                "target, or use write_file / execute_terminal (this tool cannot create, delete, or "
                "move files)."
            )
        return "\n".join(lines)

    @staticmethod
    def _mutation_facts(results: list[FileDiffResult], session_id: int) -> ToolResultFacts:
        """已写成的变更（含失败前已应用的那几个）：登记写入者后交给 core。"""
        written = FileFacts(
            mutations=tuple(result.mutation for result in results if result.mutation is not None)
        )
        write_attribution.record(session_id, written)
        return written.as_result()

    def _build_content(
        self,
        count_repairs: list[str],
        diagnostics: list[SyntaxDiagnostic],
    ) -> str | None:
        """拼装成功观察的模型可见 `content`。

        参数:
            count_repairs: 解析期为「头部计数与正文不符」的 hunk 产出的重算说明；空列表表示
                头部本来就自洽。它只是提示，不改变成功语义——补丁已按正文应用。
            diagnostics: 写后语法检查产出的诊断；空列表表示未发现问题。

        返回:
            两类信息都为空时返回 ``None``（成功且无需提示）；否则以 ``success`` 开头，按
            「写后语法问题 → 头部计数重算说明」顺序拼接，文本保持英文/ASCII（模型通道）。

        异常:
            无。

        副作用:
            无（纯字符串拼接，不读取文件）。
        """

        blocks: list[str] = []
        if diagnostics:
            blocks.append(
                "Post-write syntax check reported issues:\n"
                + self._format_syntax_reason(diagnostics)
            )
        if count_repairs:
            blocks.append(
                "note: hunk headers declared counts that did not match the hunk body; the counts "
                "were recomputed from the body and the patch was applied as written:\n"
                + "\n".join(f"  - {note}" for note in count_repairs)
            )
        if not blocks:
            return None
        return "success\n" + "\n".join(blocks)

    @staticmethod
    def _format_syntax_reason(diagnostics: list[SyntaxDiagnostic]) -> str:
        """把写后语法诊断的位置渲染成面向模型的后续建议。

        参数:
            diagnostics: 写后语法检查产出的诊断列表；由上游按语法树全量收集，本函数不设额外
                截断，`content` 的总长度由全局输出预算约束。

        返回:
            面向模型的**英文**建议句（模型通道，保持英文）：诊断为空时给出通用修正提示，
            否则逐条列出 ``line <行> col <列>`` 以及缺失或意外的 token。

        异常:
            无。

        副作用:
            无（纯字符串拼接，不读取文件）。
        """

        if not diagnostics:
            return "the patched files have syntax errors; fix them with write_file or apply_patch."
        locations = "; ".join(
            f"line {item.row} col {item.column}"
            + (f" missing '{item.expected}'" if item.expected else " unexpected token")
            for item in diagnostics
        )
        return (
            f"the patched files have syntax errors ({locations}); fix them with a new "
            "apply_patch or write_file call."
        )

    def to_definition(self) -> ToolDefinition:
        """返回该工具的注册表定义与静态 diff 展示声明。

        返回:
            以 ``self.execute`` 为 handler、携带 ``diff`` 展开布局展示声明的
            :class:`ToolDefinition`。

        异常:
            无。

        副作用:
            无（不访问文件系统）。
        """

        return ToolDefinition(
            name=self.name,
            group=self.group,
            description=self.description,
            handler=self.execute,
            args_model=self.args_model,
        )


def build_apply_patch_definition() -> ToolDefinition:
    """构造 ``apply_patch`` 的注册表定义（不访问文件系统）。

    返回:
        由 :class:`ApplyPatchTool` 产出的 :class:`ToolDefinition`。

    异常:
        无。

    副作用:
        无。
    """

    return ApplyPatchTool().to_definition()
