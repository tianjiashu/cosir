"""聊天模型的契约：workflow 只认这里的流帧与归一响应，厂商 SDK 的类型不出 ``core/llm_provider``。

每种接口协议一个实现（``openai_model``、``anthropic_model``），由 ``model_factory`` 按连接的协议分派。
对话的规范格式是 OpenAI chat 消息（一行一条，契约见 ``canonical_message``）：实现收到的是规范消息，交回的
也是规范 assistant 消息；每种协议的线上格式转换在 ``<协议>_messages``，与 SDK 打交道在 ``<协议>_model``。
协议自己的回放状态（如 Anthropic 的签名思考块）按来源连接随行保存，外壳规则在 ``canonical_message``，
payload 只有该实现读写。
"""
