"""聊天模型的契约：workflow 只认这里的流帧与归一响应，厂商 SDK 的类型不出 ``core/llm_provider``。

每种接口协议一个实现（``openai_model``、``anthropic_model``），由 ``model_factory`` 按连接的协议分派。
对话的规范格式是 OpenAI chat 消息（一行一条，见 ``message_codec``）：实现收到的是规范消息，交回的也是
规范 assistant 消息；协议自己的回放状态（如 Anthropic 的签名思考块）作为消息里的附加键随行保存，只有
该实现读写。
"""
