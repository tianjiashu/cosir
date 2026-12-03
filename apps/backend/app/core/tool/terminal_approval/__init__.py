"""终端原调用内的单次批准：待批准请求这份事实与让位规则（``pending_terminal_approval``），以及它的进程级
登记表（``terminal_approval_registry``）。

批准只存于本进程，决定不经过模型消息队列。撤销按原因区分，原调用据此给模型不同的说明：页面上的
新用户输入取代页面上的全部批准（子 Agent 的同时停下它这次驱动，见
``PendingTerminalApproval.supersede``）；用户停止、删除只撤本会话自己发起的
（``TerminalApprovalRegistry.cancel_originated``）；后端关闭撤销全部。
"""
