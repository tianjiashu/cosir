"""配置提议（``propose_configuration``）的生命周期：生成、被取代、应用（含验证与密钥写入）、收尾、放弃。

提议的唯一来源是提议调用结果行上的 ``ToolResultFacts.configuration_proposal``；用户的结局是同一行 metadata 的
``configuration_outcome``，由本服务事后写入、经工具状态事件投影到卡片（与 ``start_session`` 提议同一种做法，见
``SessionProposalService``）。

为什么不是 HITL 挂起：提议卡常驻、不挡对话，用户可以先追问再应用（HITL 下「说了别的话」会让决定作废）。应用之后
由传输层在同一事务里发出一条用户输入（「你应用了配置」），Agent 据它接着做；放弃只投一条不唤醒的
Session 级通知。应用之后没有一键还原：要撤回由用户在配置页改，或让 Agent 再提一次反向的修改。

写配置一律经条目里的目标（``targets/``；条目怎么解释成目标见 ``kinds/``），
本服务只编排：比对指纹判过期、写入、验证、算结局。
密钥值只在应用命令的这一次调用里流过，写进系统 ``.env`` / 模型连接后即丢弃，不进结局、不进日志、不进消息。

不负责：用户输入的组装与投递时机（``AssistantTransportService`` 在同一事务里写结局并入队）；同一张卡的命令互斥：
应用、收尾与放弃都由 ``AssistantTransportService`` 在 Session 闸门里调用，本服务按「已有结局」判冲突、不另设锁。
"""

from __future__ import annotations

import asyncio
import dataclasses
import difflib
import json
from collections.abc import Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import cast

from pydantic import JsonValue
from sqlalchemy.orm.session import Session as DbSession

from app.config.logging.logger import log
from app.core.tool.placeholder_settlement import publish_settled
from app.core.workflow.message_queue.message_bodies.rendering import MESSAGE_TAGS, escape_tags, tag
from app.core.workflow.message_queue.session_message import NoticeBody, SessionMessage
from app.models.configuration_proposal import (
    ConfigurationApplied,
    ConfigurationProposal,
    ConfigurationProposalOutcome,
    ProposalItem,
    ProposalItemOutcome,
    ProposalScope,
    ProposalState,
    SecretSlot,
)
from app.models.message_context.message_metadata.tool_message_metadata import (
    ToolMessageMetadata,
    ToolResultFacts,
)
from app.models.message_context.session_context import SessionContextRecord
from app.models.session.session_command_errors import SessionCommandConflictError
from app.service import depends as service_depends
from app.service.configuration.environment.configuration_service import (
    EnvironmentConfigurationService,
)
from app.service.configuration.environment.field_catalog import ENVIRONMENT_FIELDS
from app.service.configuration.mcp.configuration import MCPServerConfig
from app.service.configuration.proposal.kinds.item_kind import (
    PlannedItem,
    ProposalContext,
    ProposalItemError,
)
from app.service.configuration.proposal.kinds.registry import ITEM_KINDS
from app.service.configuration.proposal.payloads.document import DocumentPayload
from app.service.configuration.proposal.payloads.environment import EnvironmentPayload
from app.service.configuration.proposal.payloads.item_payload import ItemPayload
from app.service.configuration.proposal.payloads.mcp_server import MCPServerItemPayload
from app.service.configuration.proposal.payloads.skill import SkillImportPayload
from app.service.configuration.proposal.targets.configuration_target import ConfigurationTarget
from app.service.configuration.proposal.targets.descriptor import target_from_descriptor
from app.service.configuration.proposal.targets.environment import EnvironmentTarget
from app.service.configuration.skills.skill_import import SkillImportConflict, SkillImporter
from app.service.configuration.workspace_configuration_root import resolve_workspace_root
from app.session_runtime.session_runtime_space_registry import session_runtime_spaces
from app.storage.store_engines import main_db_factory
from app.storage.write_transaction import begin_immediate


@dataclass(frozen=True)
class RequestedItem:
    """工具交来的一项：类型、作用域与业务内容。"""

    type: str
    scope: ProposalScope | None
    payload: dict[str, JsonValue]


@dataclass(frozen=True)
class SelectedItem:
    """应用命令里勾选的一项；``payload`` 为 ``None`` 表示用户没改。"""

    id: str
    payload: dict[str, JsonValue] | None


@dataclass(frozen=True)
class AppliedChanges:
    """一次应用的产物：逐项结局与是否还有服务等登录。由传输层写进结局（并在没有待登录时发出应用消息）。"""

    outcome: ConfigurationProposalOutcome


@dataclass
class _Written:
    """一次应用写入阶段的产物，交给验证与收尾：逐项结局、要验证的目标与用到的密钥槽。"""

    proposal: ConfigurationProposal
    outcomes: dict[str, ProposalItemOutcome] = field(default_factory=dict)
    to_verify: list[tuple[str, ConfigurationTarget, JsonValue]] = field(default_factory=list)
    slots: dict[str, bool] = field(default_factory=dict)


class ConfigurationProposalService:
    """无状态：事实都在提议行与配置文件上。"""

    def __init__(self) -> None:
        self._session_crud = service_depends.get_session_crud()
        self._context_crud = service_depends.get_session_context_crud()
        self._db_factory = main_db_factory()

    # ── 生成 ──────────────────────────────────────────────────────────────

    def build(
        self,
        workspace_root: Path,
        title: str,
        requested: Sequence[RequestedItem],
        secrets: Sequence[SecretSlot],
    ) -> tuple[ConfigurationProposal, dict[str, object]]:
        """按工具交来的条目生成提议与卡片展示数据；任何一项不成立即整体拒绝（``ProposalItemError``），让模型改了重提。

        每项在这里就按应用时的同一套规则解释一遍（目标是否存在、内容是否合法），定下身份（目标描述与此刻的指纹）、
        只给界面看的预览，以及它引用的密钥槽。
        """

        for slot in secrets:
            if slot.variable in ENVIRONMENT_FIELDS and not ENVIRONMENT_FIELDS[slot.variable].secret:
                raise ProposalItemError(f"{slot.variable} 不是密钥，直接用 environment 条目修改")
        context = ProposalContext(workspace_root)
        items: list[ProposalItem] = []
        for index, request in enumerate(requested, start=1):
            kind = ITEM_KINDS.get(request.type)  # type: ignore[call-overload]
            if kind is None:
                raise ProposalItemError(f"第 {index} 项：未知的类型 {request.type}")
            try:
                payload = kind.parse(request.payload)
                scope = request.scope if kind.scoped else None
                planned = kind.plan(payload, scope, context)
                preview = self._preview(payload, planned, scope, context)
            except ProposalItemError as exc:
                raise ProposalItemError(f"第 {index} 项：{exc}") from exc
            target = planned.target
            items.append(
                ProposalItem(
                    id=f"i{index}",
                    type=kind.item_type,
                    action=planned.action,
                    scope=scope,
                    target=str(preview.get("name") or planned.label),
                    payload=payload.model_dump(mode="json"),
                    preview=preview,
                    secret_slots=tuple(self._slots_used(payload, planned, secrets)),
                    identity=None if target is None else target.descriptor,
                    before_fingerprint=(
                        None if target is None else target.fingerprint(target.read_state())
                    ),
                )
            )
        proposal = ConfigurationProposal(title=title, items=tuple(items), secrets=tuple(secrets))
        return proposal, self.display_data(proposal)

    @staticmethod
    def display_data(proposal: ConfigurationProposal) -> dict[str, object]:
        """卡片与工作台的展示数据（契约见 ``tool_ui_display_contract.md``）。

        不含身份与指纹；密钥槽只带「是否已有值」。"""

        environment = EnvironmentConfigurationService()
        return {
            "kind": "configuration-proposal",
            "title": proposal.title,
            "items": [
                {
                    "id": item.id,
                    "type": item.type,
                    "action": item.action,
                    "scope": item.scope,
                    "target": item.target,
                    "payload": item.payload,
                    "preview": item.preview,
                    "secret_slots": list(item.secret_slots),
                }
                for item in proposal.items
            ],
            "secrets": [
                {
                    "id": slot.id,
                    "label": slot.label,
                    "hint": slot.hint,
                    "help_url": slot.help_url,
                    "variable": slot.variable,
                    "configured": bool(environment.disk_value(slot.variable)),
                }
                for slot in proposal.secrets
            ],
        }

    @staticmethod
    def _preview(
        payload: ItemPayload,
        planned: PlannedItem,
        scope: ProposalScope | None,
        context: ProposalContext,
    ) -> dict[str, JsonValue]:
        """只给界面看的事实：文档原文与增删行数、导入的元数据与冲突、环境字段原值与名称；其余种类没有。"""

        target = planned.target
        if isinstance(payload, DocumentPayload) and target is not None:
            before = str(target.read_state() or "")
            added = removed = 0
            for line in difflib.unified_diff(
                before.splitlines(), payload.after.splitlines(), lineterm="", n=0
            ):
                if line.startswith("+") and not line.startswith("+++"):
                    added += 1
                elif line.startswith("-") and not line.startswith("---"):
                    removed += 1
            return {"before": before, "added": added, "removed": removed}
        if isinstance(payload, SkillImportPayload):
            try:
                info, relation, files = SkillImporter(
                    workspace_root=context.root_for(scope)
                ).preview_directory(payload.source_path)
            except ValueError as exc:
                raise ProposalItemError(str(exc)) from exc
            if relation == "identical":
                raise ProposalItemError(f"已经有内容相同的 Skill {info.name}")
            return {
                "name": info.name,
                "description": info.description,
                "files": list(files),
                "conflict": relation or "none",
            }
        if isinstance(payload, EnvironmentPayload) and target is not None:
            state = target.read_state()
            return {
                "label": ENVIRONMENT_FIELDS[payload.key].label,
                "before": None if state is None else str(state),
            }
        return {}

    @staticmethod
    def _slots_used(
        payload: ItemPayload, planned: PlannedItem, slots: Sequence[SecretSlot]
    ) -> dict[str, bool]:
        """这一项引用到的密钥槽，及没填值时是否必须填（``True``）。

        只有 MCP 服务引用密钥：看会被展开的那份配置里的 ``${变量}``（口径与连接时同一份：
        ``MCPServerConfig.variable_references``），带默认值的不必填。其余种类的正文（文档、子 Agent 提示词）写到
        ``${…}`` 只是文字，不引用密钥。
        """

        if not isinstance(payload, MCPServerItemPayload) or planned.desired is None:
            return {}
        references = MCPServerConfig.model_validate(planned.desired).variable_references()
        required = {ref.name: not ref.has_default for ref in references}
        return {
            slot.id: required[slot.variable]
            for slot in slots
            if slot.variable in required
        }

    # ── 取代 ──────────────────────────────────────────────────────────────

    def supersede_open(self, session_id: int, proposal: ConfigurationProposal) -> list[str]:
        """同一会话里还没结局、又改到同一目标的旧提议标为「已被新提议取代」，返回它们的标题。

        新提议的结果行此时还没写，所以不会取代自己。对话里因此不会同时有两张能应用的卡改同一处。
        """

        keys = {self._target_key(item) for item in proposal.items}
        superseded: list[SessionContextRecord] = []
        with begin_immediate(self._db_factory) as db:
            for row in self._proposal_rows(session_id, db):
                metadata = cast(ToolMessageMetadata, row.metadata)
                if metadata.configuration_outcome is not None:
                    continue
                old = self.proposal_of(row)
                if keys.isdisjoint(self._target_key(item) for item in old.items):
                    continue
                superseded.append(
                    self._write_outcome(row, ConfigurationProposalOutcome(state="superseded"), db)
                )
        publish_settled(superseded)
        return [self.proposal_of(row).title for row in superseded]

    @staticmethod
    def _target_key(item: ProposalItem) -> str:
        """改到哪里：有目标的按身份；导入没有目标，按作用域与来源目录。"""

        identity = item.identity or {
            "target": "skill_import",
            "scope": item.scope,
            "name": item.payload["source_path"],
        }
        return json.dumps(identity, sort_keys=True)

    # ── 应用 ──────────────────────────────────────────────────────────────

    async def apply(
        self,
        session_id: int,
        tool_call_id: str,
        selected: Sequence[SelectedItem],
        secrets: Mapping[str, str],
    ) -> AppliedChanges:
        """按用户勾选（可能改过内容）的条目写入配置并验证，返回逐项结局；结局与应用消息由调用方写进同一事务。

        两段：线程里写入（读库、文件锁、原子写都是阻塞 IO，不能占着事件循环）→ 事件循环上等验证（MCP 测试
        要联网）。一项失败不影响其余各项；过期的项不写。

        异常:
            KeyError: Session 不存在。
            SessionCommandConflictError: ``PROPOSAL_UNAVAILABLE``（已有结局、回合已撤回、继承来的）。
            ProposalItemError: 勾选了提议之外的条目，或要写的条目用到的密钥没填（整体拒绝，什么都不写）。
        """

        written = await asyncio.to_thread(self._write, session_id, tool_call_id, selected, secrets)
        for item_id, target, after in written.to_verify:
            verification, message = await self._verify(target, after)
            written.outcomes[item_id] = written.outcomes[item_id].model_copy(
                update={"verification": verification, "message": message}
            )
        return self._conclude(session_id, tool_call_id, written)

    def _write(
        self,
        session_id: int,
        tool_call_id: str,
        selected: Sequence[SelectedItem],
        secrets: Mapping[str, str],
    ) -> _Written:
        """先逐项判过期与解释（身份变了即这一项失败），再只写还要写的条目用到的密钥，最后逐项「锁内比对 → 写入」。"""

        session = self._session_crud.get(session_id)
        row = self._proposal_row(session_id, tool_call_id)
        if cast(ToolMessageMetadata, row.metadata).configuration_outcome is not None:
            raise self._unavailable("这个提议已经处理过了")
        proposal = self.proposal_of(row)
        context = ProposalContext(resolve_workspace_root(session.workspace_id))
        values = {slot_id: value for slot_id, value in secrets.items() if value}
        written = _Written(proposal)
        pending: list[tuple[ProposalItem, PlannedItem, tuple[str, ...]]] = []
        for item, payload in self._chosen(proposal, selected):
            edited = tuple(sorted(self._edited_fields(item.payload, payload)))
            if item.identity is not None:
                target = target_from_descriptor(item.identity)
                if target.fingerprint(target.read_state()) != item.before_fingerprint:
                    written.outcomes[item.id] = self._stale(item, edited)
                    continue
            try:
                planned, parsed = self._plan(item, payload, context)
            except ProposalItemError as exc:
                written.outcomes[item.id] = ProposalItemOutcome(
                    id=item.id, result="failed", message=str(exc), edited_fields=edited
                )
                continue
            pending.append((item, planned, edited))
            written.slots |= self._slots_used(parsed, planned, proposal.secrets)
        self._require_secrets(proposal, written.slots, values)
        self._write_secrets(proposal, written.slots, values)
        for item, planned, edited in pending:
            outcome, write = self._apply_item(item, planned, context, edited)
            written.outcomes[item.id] = outcome
            if write is not None:
                written.to_verify.append((item.id, *write))
        return written

    def _conclude(self, session_id: int, tool_call_id: str, written: _Written) -> AppliedChanges:
        """补齐没勾选的项、算结局状态。"""

        proposal = written.proposal
        for item in proposal.items:
            written.outcomes.setdefault(item.id, ProposalItemOutcome(id=item.id, result="skipped"))
        ordered = tuple(written.outcomes[item.id] for item in proposal.items)
        state: ProposalState = (
            "needs_login" if any(o.verification == "needs_login" for o in ordered) else "applied"
        )
        log.info(
            "configuration_proposal_applied",
            extra={
                "msg": "配置提议已应用",
                "data": {
                    "session_id": session_id,
                    "tool_call_id": tool_call_id,
                    "state": state,
                    "results": {o.id: (o.result, o.verification) for o in ordered},
                },
            },
        )
        return AppliedChanges(
            ConfigurationProposalOutcome(state=state, items=ordered)
        )

    @staticmethod
    def _chosen(
        proposal: ConfigurationProposal, selected: Sequence[SelectedItem]
    ) -> list[tuple[ProposalItem, dict[str, JsonValue]]]:
        chosen = []
        for selection in selected:
            try:
                item = proposal.item(selection.id)
            except KeyError as exc:
                raise ProposalItemError(f"提议里没有条目 {selection.id}") from exc
            chosen.append(
                (item, selection.payload if selection.payload is not None else item.payload)
            )
        return chosen

    @staticmethod
    def _plan(
        item: ProposalItem,
        payload: dict[str, JsonValue],
        context: ProposalContext,
    ) -> tuple[PlannedItem, ItemPayload]:
        """按用户给的内容解释这一项；身份必须与提议时一致（用户只能改内容，不能改名或换目标）。"""

        kind = ITEM_KINDS[item.type]
        parsed = kind.parse(payload)
        planned = kind.plan(parsed, item.scope, context)
        if item.identity is None:
            if payload != item.payload:
                raise ProposalItemError("这一项不能修改：请让 Agent 重新提议")
        elif planned.target is None or planned.target.descriptor != item.identity:
            raise ProposalItemError("提议里不能改名：请让 Agent 按新名字重新提议")
        return planned, parsed

    @staticmethod
    def _edited_fields(
        original: Mapping[str, JsonValue], edited: Mapping[str, JsonValue]
    ) -> set[str]:
        """用户改过的字段名（嵌套对象展开一层）；只用于告诉模型「这几处用户改了」，不含值。payload 只有业务字段，
        所以纯结构比较即可，不需要排除名单。"""

        changed: set[str] = set()
        for key in set(original) | set(edited):
            before, after = original.get(key), edited.get(key)
            if isinstance(before, dict) and isinstance(after, dict):
                changed |= {
                    f"{key}.{sub}"
                    for sub in ConfigurationProposalService._edited_fields(before, after)
                }
            elif before != after:
                changed.add(key)
        return changed

    @staticmethod
    def _stale(item: ProposalItem, edited: tuple[str, ...]) -> ProposalItemOutcome:
        return ProposalItemOutcome(
            id=item.id, result="stale", message="这项配置在提议之后被改过", edited_fields=edited
        )

    @staticmethod
    def _require_secrets(
        proposal: ConfigurationProposal, used: Mapping[str, bool], values: Mapping[str, str]
    ) -> None:
        """还要写的条目用到、必须有值却没填的密钥：变量此刻在本机已有值的（「使用已有的值」）不必再填。"""

        environment = EnvironmentConfigurationService()
        missing = [
            proposal.secret(slot_id).label
            for slot_id, required in used.items()
            if required
            and slot_id not in values
            and not environment.disk_value(proposal.secret(slot_id).variable)
        ]
        if missing:
            raise ProposalItemError(f"还需要填写：{'、'.join(dict.fromkeys(missing))}")

    @staticmethod
    def _write_secrets(
        proposal: ConfigurationProposal, used: Mapping[str, bool], values: Mapping[str, str]
    ) -> None:
        """把密钥写进变量，只写还要写的条目用到的。"""

        for slot in proposal.secrets:
            value = values.get(slot.id)
            if not value or slot.id not in used:
                continue
            target = EnvironmentTarget(slot.variable)
            with target.locked():
                target.write_state(value)

    @staticmethod
    def _apply_item(
        item: ProposalItem,
        planned: PlannedItem,
        context: ProposalContext,
        edited: tuple[str, ...],
    ) -> tuple[ProposalItemOutcome, tuple[ConfigurationTarget, JsonValue] | None]:
        """写一项；返回结局，写成功时另返回「目标、写入后」（交给验证）。"""

        result = "applied_edited" if edited else "applied"
        if planned.target is None:
            return ConfigurationProposalService._import_skill(item, context, edited), None
        target = planned.target
        try:
            with target.locked():
                current = target.read_state()
                if target.fingerprint(current) != item.before_fingerprint:
                    return ConfigurationProposalService._stale(item, edited), None
                target.write_state(planned.desired)
                after = target.read_state()
        # 领域 service 的拒绝（校验、名称冲突、IO）都是这一项失败，不拖垮其余各项。
        except Exception as exc:  # noqa: BLE001 —— 已记 warning 与堆栈；收敛为这一项失败
            log.warning(
                "configuration_proposal_item_failed",
                exc_info=True,
                extra={
                    "msg": "配置提议的一项没写成",
                    "data": {"item": item.id, "type": item.type, "error": str(exc)},
                },
            )
            return ProposalItemOutcome(
                id=item.id, result="failed", message=str(exc), edited_fields=edited
            ), None
        return (
            ProposalItemOutcome(id=item.id, result=result, edited_fields=edited),  # type: ignore[arg-type]
            (target, after),
        )

    @staticmethod
    def _import_skill(
        item: ProposalItem, context: ProposalContext, edited: tuple[str, ...]
    ) -> ProposalItemOutcome:
        """导入用提议时定下的冲突处理方式（``preview.conflict``），不取用户回传。"""

        conflict = item.preview.get("conflict")
        resolution = None if conflict in (None, "none") else conflict
        try:
            info = SkillImporter(workspace_root=context.root_for(item.scope)).import_directory(
                str(item.payload["source_path"]),
                resolution,  # type: ignore[arg-type]
            )
        except (SkillImportConflict, ValueError, OSError) as exc:
            return ProposalItemOutcome(
                id=item.id, result="failed", message=str(exc), edited_fields=edited
            )
        return ProposalItemOutcome(
            id=item.id,
            result="applied_edited" if edited else "applied",
            verification="verified",
            message=f"已导入 · {info.name}",
            edited_fields=edited,
        )

    @staticmethod
    async def _verify(target: ConfigurationTarget, after: JsonValue):  # type: ignore[no-untyped-def]
        try:
            return await target.verify(after)
        # 验证是写入后的检查：失败只记成这一项「验证失败」，配置已经写入。
        except Exception as exc:  # noqa: BLE001 —— 已记 warning 与堆栈；收敛为这一项验证失败
            log.warning(
                "configuration_proposal_verify_failed",
                exc_info=True,
                extra={
                    "msg": "配置提议的验证出错",
                    "data": {"target": target.descriptor, "error": str(exc)},
                },
            )
            return "failed", str(exc)

    # ── 收尾（待登录 → 已应用） ─────────────────────────────────────────────

    def refreshed_after_login(
        self, session_id: int, tool_call_id: str
    ) -> ConfigurationProposalOutcome:
        """用户登录授权完成或跳过之后：按本机测试记录重算待登录的各项（通过即已验证，否则仍记待登录）。

        异常:
            SessionCommandConflictError: ``PROPOSAL_UNAVAILABLE``（不是待登录状态）。
        """

        from app.service.configuration.mcp.configuration import visible_servers
        from app.service.configuration.mcp.configuration_view import MCPServerEntry

        session = self._session_crud.get(session_id)
        row = self._proposal_row(session_id, tool_call_id)
        outcome = cast(ToolMessageMetadata, row.metadata).configuration_outcome
        if outcome is None or outcome.state != "needs_login":
            raise self._unavailable("这个提议不在等登录授权")
        proposal = self.proposal_of(row)
        root = resolve_workspace_root(session.workspace_id)
        statuses = {
            (entry.server.scope.workspace_root is None, entry.server.name): entry.status
            for entry in MCPServerEntry.for_servers(visible_servers(root))
        }
        items = []
        for item_outcome in outcome.items:
            if item_outcome.verification != "needs_login":
                items.append(item_outcome)
                continue
            item = proposal.item(item_outcome.id)
            name = cast(dict[str, JsonValue], item.identity)["name"]
            status = statuses.get((item.scope == "system", str(name)))
            items.append(
                item_outcome.model_copy(
                    update=(
                        {"verification": "verified", "message": "已登录授权"}
                        if status == "available"
                        else {"message": "还没有登录授权"}
                    )
                )
            )
        return outcome.model_copy(update={"state": "applied", "items": tuple(items)})

    # ── 结局写入 ──────────────────────────────────────────────────────────

    def settle(
        self,
        session_id: int,
        tool_call_id: str,
        outcome: ConfigurationProposalOutcome,
        db: DbSession,
    ) -> SessionContextRecord:
        """在调用方事务里写结局（应用、收尾），返回更新后的行；提交后由调用方 :meth:`publish`。

        允许的前进：没有结局 → 待登录 / 已应用；待登录 → 已应用。
        """

        row = self._proposal_row(session_id, tool_call_id, db)
        current = cast(ToolMessageMetadata, row.metadata).configuration_outcome
        allowed = current is None or (current.state == "needs_login" and outcome.state == "applied")
        if not allowed:
            raise self._unavailable("这个提议已经处理过了")
        return self._write_outcome(row, outcome, db)

    @staticmethod
    def publish(record: SessionContextRecord) -> None:
        publish_settled([record])

    @staticmethod
    def applied_input(
        proposal: ConfigurationProposal, outcome: ConfigurationProposalOutcome, tool_call_id: str
    ) -> tuple[str, ConfigurationApplied]:
        """应用消息：模型读的逐项结局，与界面那一行的展示绑定。

        它以用户输入交给模型（应用是用户的动作），所以正文不回显模型自己写的文字（标题、目标名、密钥槽说明）：
        那些会借到用户的口吻。条目按提议里的编号指代，模型在自己那次调用里认得它们；结局说明是本仓或领域
        service 的文字，仍防全部消息层标签。
        """

        lines = []
        for item_outcome in outcome.items:
            item = proposal.item(item_outcome.id)
            detail = item_outcome.result
            if item_outcome.edited_fields:
                detail += f" [user edited: {', '.join(item_outcome.edited_fields)}]"
            if item_outcome.verification:
                detail += f", {item_outcome.verification}"
            if item_outcome.message:
                detail += f" — {item_outcome.message}"
            lines.append(f"- {item.id} ({item.type}): {detail}")
        if proposal.secrets:
            lines.append("- secrets: handled by the user; the values are not visible to you")
        text = tag(
            "configuration_applied",
            escape_tags("\n".join(lines), MESSAGE_TAGS),
            {"tool_call_id": tool_call_id},
        )
        applied = sum(1 for o in outcome.items if o.result in {"applied", "applied_edited"})
        failed = sum(1 for o in outcome.items if o.result == "failed" or o.verification == "failed")
        needs_login = sum(1 for o in outcome.items if o.verification == "needs_login")
        return text, ConfigurationApplied(
            tool_call_id=tool_call_id,
            title=proposal.title,
            applied=applied,
            failed=failed,
            needs_login=needs_login,
        )

    # ── 放弃 ──────────────────────────────────────────────────────────

    def dismiss(self, session_id: int, tool_call_id: str) -> None:
        """用户不要这次提议：记下结局，投一条不唤醒的 Session 级通知；重复放弃是同一个结果。"""

        self._session_crud.get(session_id)
        with begin_immediate(self._db_factory) as db:
            row = self._proposal_row(session_id, tool_call_id, db)
            outcome = cast(ToolMessageMetadata, row.metadata).configuration_outcome
            if outcome is not None and outcome.state == "dismissed":
                return
            if outcome is not None:
                raise self._unavailable("这个提议已经处理过了")
            record = self._write_outcome(row, ConfigurationProposalOutcome(state="dismissed"), db)
            self._notify(
                session_id,
                tool_call_id,
                f"The user dismissed your configuration proposal ({tool_call_id}); nothing was changed.",
                db,
            )
        self.publish(record)

    def _proposal_rows(
        self, session_id: int, db: DbSession | None = None
    ) -> Iterator[SessionContextRecord]:
        for row in self._context_crud.get(session_id, include_in_context=False, db=db):
            metadata = row.metadata
            if (
                row.retained
                and row.run_id is not None
                and row.message["role"] == "tool"
                and isinstance(metadata, ToolMessageMetadata)
                and metadata.facts is not None
                and metadata.facts.configuration_proposal is not None
            ):
                yield row

    def _proposal_row(
        self, session_id: int, tool_call_id: str, db: DbSession | None = None
    ) -> SessionContextRecord:
        """提议所在的结果行：仍保留、属于本会话自己 Run 的行；读不到（撤回、继承来的）即不可用。"""
        row = next(
            (
                r
                for r in self._proposal_rows(session_id, db)
                if r.message["tool_call_id"] == tool_call_id
            ),
            None,
        )
        if row is None:
            raise self._unavailable("这个提议已不可用")
        return row

    def _write_outcome(
        self, row: SessionContextRecord, outcome: ConfigurationProposalOutcome, db: DbSession
    ) -> SessionContextRecord:
        metadata = cast(ToolMessageMetadata, row.metadata)
        updated = dataclasses.replace(
            row, metadata=metadata.model_copy(update={"configuration_outcome": outcome})
        )
        self._context_crud.replace_message(row.session_id, row.sequence, updated, db=db)
        log.info(
            "configuration_proposal_outcome",
            extra={
                "msg": "配置提议有了新结局",
                "data": {
                    "session_id": row.session_id,
                    "tool_call_id": row.message.get("tool_call_id"),
                    "state": outcome.state,
                },
            },
        )
        return updated

    @staticmethod
    def _notify(session_id: int, tool_call_id: str, content: str, db: DbSession) -> None:
        body = NoticeBody(
            content=content,
            notice_kind="configuration_proposal_settled",
            tool_call_ids=[tool_call_id],
        )
        session_runtime_spaces.enqueue(session_id, SessionMessage.of(body), db=db)

    @staticmethod
    def _unavailable(message: str) -> SessionCommandConflictError:
        return SessionCommandConflictError("PROPOSAL_UNAVAILABLE", message, retryable=False)

    @staticmethod
    def proposal_of(row: SessionContextRecord) -> ConfigurationProposal:
        facts = cast(ToolResultFacts, cast(ToolMessageMetadata, row.metadata).facts)
        return cast(ConfigurationProposal, facts.configuration_proposal)
