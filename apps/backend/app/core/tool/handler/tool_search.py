"""tool_search 工具：把延迟工具的完整定义取进上下文，之后的请求就能直接调用它们。

行为与本仓对齐的 ToolSearch 一致（契约逐条见 ``handler/deferred/catalog_search``）：命中时成功观察的正文是
``<functions>`` 块，每个工具一行 ``<function>{...}</function>``，与请求里的定义逐字相同；没有命中也是成功，正文
``No matching deferred tools found``。``select:`` 里目录中没有的名字另起一行点名。块后一句说明这些工具已加载、
可以按名字直接调用：定义只在这条结果里，
不进请求的工具列表（加载不打断提示词缓存，见 ``RequestTools``）。被取出的工具随观察的 ``facts`` 写进结果行
metadata（外部工具存定义快照、内置工具存名字），那就是「已加载」的唯一事实；同一批里随后调用刚加载的工具仍会
被拒，下一批才放行。

目录是 ``DeferredCatalog``：Session 固化的延迟内置工具（经 ``ToolExecutionContext.request_tools`` 交来）加上外部
工具。外部目录读不出来时内置工具照常可检索；什么都没命中时才把不可用的原因作为错误返回。

不重复加载：命中的工具已加载且定义没变时，不再给定义、不再记加载，只提醒模型它已加载、直接调用；外部工具的
定义变了（目录通知让模型重新加载）照常给新版本。

只交付完整定义：正文自己守这次调用的预算（``output_budget_chars``，同批调用均分），不交给通用截断——那会从中间
切开定义，模型拿着半截 schema 却被当成已加载，只能凭名字猜参数。按命中顺序整条装入，放不下的跳过、继续试后面的
（大定义不挡小定义），被跳过的只点名、不算加载：模型要用时再单独检索（单独一次调用拿到整条上限）。单条定义连
整条上限（``MAX_OUTPUT_CHARS``）都放不下是工具本身不合理，直接拒绝并说明、不引导重试；内置工具由测试保证不会如此，
只有外部工具（MCP 服务给的 schema）可能碰到。内置与外部同一条规则：facts 只记交付了的，Anthropic 协议按 facts
追加 MCP 定义也就只追加交付了的。
"""

import json
import logging

from app.common.config.constant import Constant
from app.common.config.logging.logger import log
from app.core.tool.handler.deferred.catalog_search import search_catalog, unknown_selected
from app.core.tool.handler.deferred.deferred_catalog import DeferredCatalog, DeferredEntry
from app.core.tool.handler.deferred.tool_search_args import ToolSearchArgs
from app.core.tool.results.tool_error import tool_error
from app.core.tool.results.tool_success import tool_success
from app.core.tool.schemas import TOOL_SEARCH, ToolDefinition, ToolExecutionContext, ToolObservation
from app.core.tool.schemas.request_tools import RequestTools
from app.core.tool.schemas.tool_grouping import TOOL_GROUP_MCP
from app.core.tool.tool_base import HandlerBase
from app.models.message_context.message_metadata.tool_message_metadata import ToolResultFacts

NO_MATCH = "No matching deferred tools found"
# 重复加载时的提醒：不再给一遍定义（也不再记一次加载），指回模型已有的那份。
_ALREADY_LOADED = (
    "Already loaded — their schemas are in an earlier tool_search result in this conversation. Do not load "
    "them again; call them directly by name:\n"
)
# 加载的定义只在这条结果里、不进请求的工具列表（见 ``RequestTools``），所以明说可以按名字直接调用。
_LOADED_NOTE = (
    "These tools are now loaded. Their definitions stay in this result instead of your tool list; call them "
    "directly by name with arguments matching the schemas above, exactly like your other tools."
)
# 放不下的不催着补齐：模型选的工具未必都用得上，要用时再取；单独一次调用拿到整条上限，所以点明「单独」。
_NO_ROOM = (
    "Not loaded (no room in this result): {names}. Load them with tool_search when you need them, "
    "in a call of its own."
)
# 单独检索也放不下：正常工具的定义远小于这个上限，到这个量级是工具本身不合理（多半是外部服务的 schema 失控），
# 直接拒绝、不引导重试；日志记下每条多大，供用户排查是哪个服务。
_TOO_LARGE = "Not loadable: the definition is over {limit} characters, too large for a sensible tool: {names}."
# 结果正文里几段之间的分隔，装填时按它算长度。
_BLOCK_SEPARATOR = "\n\n"


class ToolSearchTool(HandlerBase):
    name: str = TOOL_SEARCH
    description: str = (
        "Fetches full schema definitions for deferred tools so they can be called.\n\n"
        "Deferred tools appear by name in a message from the system. Until fetched, only the name is "
        "known — there is no parameter schema, so the tool cannot be invoked. This tool takes a query, "
        "matches it against the deferred tool list, and returns the matched tools' complete JSONSchema "
        "definitions inside a <functions> block. Once a tool's schema appears in that result, it is "
        "callable exactly like any of your other tools.\n\n"
        'Result format: each matched tool appears as one <function>{"description": "...", "name": '
        '"...", "parameters": {...}}</function> line inside the <functions> block — the same encoding '
        "as your other tool definitions.\n\n"
        "Query forms:\n"
        '- "select:mcp__github__create_issue,mcp__github__get_issue" — fetch these exact tools by name\n'
        '- "notebook jupyter" — keyword search, up to max_results best matches\n'
        '- "+slack send" — require "slack" in the name, rank by remaining terms'
    )
    args_model: type[ToolSearchArgs] = ToolSearchArgs
    group = TOOL_GROUP_MCP

    def execute(
        self, query: str, max_results: int, execution_context: ToolExecutionContext
    ) -> ToolObservation:
        request_tools = execution_context.request_tools or RequestTools((), frozenset())
        catalog = DeferredCatalog.read(
            request_tools.deferred_schemas, str(execution_context.workspace_root)
        )
        matched = search_catalog(catalog.entries, query, max_results)
        unknown = unknown_selected(catalog.entries, query)
        # 点名的名字不在目录里要说出来：否则模型以为都加载了，调用时才被准入拒绝。
        unknown_note = (
            f"Not in the catalog (names are exact): {', '.join(unknown)}" if unknown else ""
        )
        if not matched:
            if catalog.unavailable is not None:
                return tool_error(
                    self.name,
                    catalog.unavailable,
                    tool_call_id=execution_context.tool_call_id,
                    status_hint="目录不可用",
                )
            content = f"{NO_MATCH}. {unknown_note}" if unknown_note else NO_MATCH
            return tool_success(self.name, content, tool_call_id=execution_context.tool_call_id)
        fresh = [entry for entry in matched if not self._already_loaded(entry, request_tools)]
        loaded = [entry.name for entry in matched if self._already_loaded(entry, request_tools)]
        if loaded:
            log.info(
                "tool_search_already_loaded",
                extra={
                    "msg": "检索命中已加载的延迟工具，不重复加载",
                    "data": {"tool_call_id": execution_context.tool_call_id, "tools": loaded},
                },
            )
        notes = []
        if loaded:
            notes.append(_ALREADY_LOADED + "\n".join(loaded))
        if unknown_note:
            notes.append(unknown_note)
        delivered, no_room, too_large = self._fit(
            fresh, notes, execution_context.output_budget_chars
        )
        if no_room or too_large:
            log.log(
                logging.WARNING if too_large else logging.INFO,
                "tool_search_definitions_withheld",
                extra={
                    "msg": "延迟工具定义放不下这次结果，未交付",
                    "data": {
                        "tool_call_id": execution_context.tool_call_id,
                        "budget_chars": execution_context.output_budget_chars,
                        "no_room": [entry.name for entry in no_room],
                        "too_large": {
                            entry.name: len(self._render_functions([entry])) for entry in too_large
                        },
                    },
                },
            )
        blocks = [self._render_functions(delivered)] if delivered else []
        blocks.extend(notes)
        blocks.extend(self._withheld_notes(no_room, too_large))
        external = tuple(entry.external for entry in delivered if entry.external is not None)
        builtin = tuple(entry.name for entry in delivered if entry.external is None)
        return tool_success(
            self.name,
            _BLOCK_SEPARATOR.join(blocks),
            tool_call_id=execution_context.tool_call_id,
            facts=ToolResultFacts(
                loaded_external_tools=external or None, loaded_builtin_tools=builtin or None
            )
            if delivered
            else None,
        )

    @classmethod
    def _fit(
        cls, fresh: list[DeferredEntry], notes: list[str], budget: int
    ) -> tuple[list[DeferredEntry], list[DeferredEntry], list[DeferredEntry]]:
        """按命中顺序整条装入预算，返回（交付、这次放不下、永远放不下）。

        说明放不下的那几行要等装完才知道内容，先按「全部都没交付」给它们留足长度（名字短，多留的可以忽略），
        这样装下的定义加上之后写出的说明一定不超预算，不必回头再裁。
        """
        too_large: list[DeferredEntry] = []
        candidates: list[DeferredEntry] = []
        for entry in fresh:
            alone = len(cls._render_functions([entry]))
            (too_large if alone > Constant.Tools.MAX_OUTPUT_CHARS else candidates).append(entry)
        reserved = sum(
            len(block) + len(_BLOCK_SEPARATOR)
            for block in (*notes, *cls._withheld_notes(candidates, too_large))
        )
        delivered: list[DeferredEntry] = []
        no_room: list[DeferredEntry] = []
        for entry in candidates:
            if len(cls._render_functions([*delivered, entry])) + reserved <= budget:
                delivered.append(entry)
            else:
                no_room.append(entry)
        return delivered, no_room, too_large

    @staticmethod
    def _withheld_notes(no_room: list[DeferredEntry], too_large: list[DeferredEntry]) -> list[str]:
        notes = []
        if no_room:
            notes.append(_NO_ROOM.format(names=", ".join(entry.name for entry in no_room)))
        if too_large:
            notes.append(
                _TOO_LARGE.format(
                    limit=Constant.Tools.MAX_OUTPUT_CHARS,
                    names=", ".join(entry.name for entry in too_large),
                )
            )
        return notes

    @staticmethod
    def _already_loaded(entry: DeferredEntry, request_tools: RequestTools) -> bool:
        """已加载且定义没变：内置工具的定义随工具面固化、不会变；外部工具要和加载时的快照一致——服务改了定义
        （目录通知已让模型重新加载），这次就该给新版本。"""
        if entry.external is None:
            return entry.name in request_tools.loaded_builtin
        return request_tools.external.get(entry.name) == entry.external

    @staticmethod
    def _render_functions(entries: list[DeferredEntry]) -> str:
        """``<functions>`` 块：每个工具一行，JSON 与请求里的定义同一份。

        MCP 服务给的描述是外部文字：``</`` 写成 JSON 等价的 ``<\\/``，值不变，却闭合不了 ``</function>``。
        """
        lines = (
            "<function>"
            + json.dumps(entry.function, ensure_ascii=False).replace("</", "<\\/")
            + "</function>"
            for entry in entries
        )
        return "<functions>\n" + "\n".join(lines) + "\n</functions>\n" + _LOADED_NOTE

    def to_definition(self) -> ToolDefinition:
        return ToolDefinition(
            name=self.name,
            group=self.group,
            description=self.description,
            handler=self.execute,
            args_model=self.args_model,
        )


def build_tool_search_definition() -> ToolDefinition:
    return ToolSearchTool().to_definition()
