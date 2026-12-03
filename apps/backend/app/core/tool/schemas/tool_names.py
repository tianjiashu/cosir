"""Canonical names for every built-in Agent tool.

Tool names are part of the model, runtime, persistence-rebuild, and frontend transport
contracts.  Keep their string values in this module so a rename cannot silently leave one
of those boundaries comparing a stale literal.
"""

from typing import Final, Literal, TypeAlias

TOOL_READ_FILE: Final[str] = "read_file"
TOOL_WRITE_FILE: Final[str] = "write_file"
TOOL_EDIT_FILE: Final[str] = "edit_file"
TOOL_APPLY_PATCH: Final[str] = "apply_patch"
TOOL_SEARCH_CONTENT: Final[str] = "search_content"
TOOL_FIND_FILES: Final[str] = "find_files"
TOOL_EXECUTE_TERMINAL: Final[str] = "execute_terminal"
TOOL_TERMINAL_LIST: Final[str] = "terminal_list"
TOOL_TERMINAL_READ: Final[str] = "terminal_read"
TOOL_TERMINAL_WRITE: Final[str] = "terminal_write"
TOOL_TERMINAL_STOP: Final[str] = "terminal_stop"
TOOL_WEB_SEARCH: Final[str] = "web_search"
TOOL_WEB_FETCH: Final[str] = "web_fetch"
TOOL_BROWSER_NAVIGATE: Final[str] = "browser_navigate"
TOOL_BROWSER_SNAPSHOT: Final[str] = "browser_snapshot"
TOOL_BROWSER_ACT: Final[str] = "browser_act"
TOOL_BROWSER_SCREENSHOT: Final[str] = "browser_screenshot"
TOOL_BROWSER_TABS: Final[str] = "browser_tabs"
TOOL_BROWSER_LOGS: Final[str] = "browser_logs"
TOOL_BROWSER_EVALUATE: Final[str] = "browser_evaluate"
TOOL_DELEGATE_TASK: Final[str] = "delegate_task"
TOOL_START_SESSION: Final[str] = "start_session"
TOOL_SESSION_SEND: Final[str] = "session_send"
TOOL_SESSION_LIST: Final[str] = "session_list"
TOOL_SESSION_READ: Final[str] = "session_read"
TOOL_SESSION_STOP: Final[str] = "session_stop"
TOOL_WAIT_MESSAGES: Final[str] = "wait_messages"
TOOL_READ_CONFIGURATION: Final[str] = "read_configuration"
TOOL_PROPOSE_CONFIGURATION: Final[str] = "propose_configuration"
TOOL_SEARCH_MCP_REGISTRY: Final[str] = "search_mcp_registry"
TOOL_ASK_USER: Final[str] = "ask_user"
TOOL_PRESENT_DELIVERABLES: Final[str] = "present_deliverables"
TOOL_OFFER_NEXT_STEP: Final[str] = "offer_next_step"
TOOL_SKILL: Final[str] = "skill"
TOOL_SEARCH: Final[str] = "tool_search"

ToolName: TypeAlias = Literal[
    "read_file",
    "write_file",
    "edit_file",
    "apply_patch",
    "search_content",
    "find_files",
    "execute_terminal",
    "terminal_list",
    "terminal_read",
    "terminal_write",
    "terminal_stop",
    "web_search",
    "web_fetch",
    "browser_navigate",
    "browser_snapshot",
    "browser_act",
    "browser_screenshot",
    "browser_tabs",
    "browser_logs",
    "browser_evaluate",
    "delegate_task",
    "start_session",
    "session_send",
    "session_list",
    "session_read",
    "session_stop",
    "wait_messages",
    "read_configuration",
    "propose_configuration",
    "search_mcp_registry",
    "ask_user",
    "present_deliverables",
    "offer_next_step",
    "skill",
    "tool_search",
]

ALL_TOOL_NAMES: Final[tuple[str, ...]] = (
    TOOL_READ_FILE,
    TOOL_WRITE_FILE,
    TOOL_EDIT_FILE,
    TOOL_APPLY_PATCH,
    TOOL_SEARCH_CONTENT,
    TOOL_FIND_FILES,
    TOOL_EXECUTE_TERMINAL,
    TOOL_TERMINAL_LIST,
    TOOL_TERMINAL_READ,
    TOOL_TERMINAL_WRITE,
    TOOL_TERMINAL_STOP,
    TOOL_WEB_SEARCH,
    TOOL_WEB_FETCH,
    TOOL_BROWSER_NAVIGATE,
    TOOL_BROWSER_SNAPSHOT,
    TOOL_BROWSER_ACT,
    TOOL_BROWSER_SCREENSHOT,
    TOOL_BROWSER_TABS,
    TOOL_BROWSER_LOGS,
    TOOL_BROWSER_EVALUATE,
    TOOL_DELEGATE_TASK,
    TOOL_START_SESSION,
    TOOL_SESSION_SEND,
    TOOL_SESSION_LIST,
    TOOL_SESSION_READ,
    TOOL_SESSION_STOP,
    TOOL_WAIT_MESSAGES,
    TOOL_READ_CONFIGURATION,
    TOOL_PROPOSE_CONFIGURATION,
    TOOL_SEARCH_MCP_REGISTRY,
    TOOL_ASK_USER,
    TOOL_PRESENT_DELIVERABLES,
    TOOL_OFFER_NEXT_STEP,
    TOOL_SKILL,
    TOOL_SEARCH,
)
