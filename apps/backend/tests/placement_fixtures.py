"""不经注册表的规则测试用的工具位置表；与真实注册表一致由 ``test_tool_registry_display_guard`` 核对。"""

from app.core.tool.tool_placement import ToolPlacement, ToolPlacements

# 不是「过程里合成一行」的工具全在这里，其余都是。
SPECIAL_PLACEMENTS = {
    "show_widget": ToolPlacement.content(identity="title"),
    "edit_widget": ToolPlacement.content(identity="title"),
    "present_deliverables": ToolPlacement.content(),
    "propose_configuration": ToolPlacement.footer("configuration"),
    "start_session": ToolPlacement.footer("proposals"),
    "offer_next_step": ToolPlacement.footer("next-step"),
    "ask_user": ToolPlacement.standalone(),
    "delegate_task": ToolPlacement.standalone(),
    "wait_messages": ToolPlacement.hidden(),
}
PLACEMENTS = ToolPlacements(SPECIAL_PLACEMENTS)
