/**
 * 长用户消息收起后的高度，气泡渲染（`UserMessageBubble`）与虚拟列表估高共用，改一处两边一致。
 *
 * 连同省下的按钮约 10 行正文：一般的需求描述原样完整显示，贴整段规则、日志这类才会收起。
 */
export const USER_MESSAGE_CLAMP_HEIGHT = 240;
