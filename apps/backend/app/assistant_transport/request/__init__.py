"""Assistant Transport 请求的 wire schema。"""

from app.assistant_transport.request.configuration_proposal_request import (
    ApplyConfigurationRequest,
    FinishConfigurationRequest,
)
from app.assistant_transport.request.session_command_request import (
    DecisionRequest,
    ProposalHereRequest,
    SendMessageRequest,
)
from app.assistant_transport.request.terminal_mode_request import TerminalModeRequest

__all__ = [
    "ApplyConfigurationRequest",
    "DecisionRequest",
    "FinishConfigurationRequest",
    "ProposalHereRequest",
    "SendMessageRequest",
    "TerminalModeRequest",
]
