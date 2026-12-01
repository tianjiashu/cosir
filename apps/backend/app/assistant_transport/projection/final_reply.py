"""最终回复是现有响应与 Run 结局的展示投影，不读取结构化支线的 final_output。"""


def is_final_reply(status: str, stop: str | None, text: str) -> bool:
    """只按 Run 结局判断：调用方先按 ``core/context/final_reply`` 选定回复；截断、取消与空输出不构成最终回复。

    ``stop`` 是归一后的结束原因（``model_response.StopKind``）：完成的 Run 把它记作 ``end_reason``，
    响应行记在 metadata 的 ``stop`` 上，只有正常说完（``end``）才算。
    """
    return status == "completed" and stop == "end" and bool(text.strip())
