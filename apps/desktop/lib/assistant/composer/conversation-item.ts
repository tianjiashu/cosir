import type { Capsule } from "@/lib/assistant/capsules";

/**
 * 对话里已有的一张图（回复、工具结果、附件、灯箱）：`src` 是界面上能显示的原图地址（附件内容地址、工作区文件地址、
 * data/blob，不是缩略图），`name` 是加入后附件卡上的文件名。输入框按地址取原图字节，作为图片附件加入
 * （`components/composer/assistant-composer-attachments.ts`）。
 */
export type ConversationImage = { kind: "image"; src: string; name: string };

/**
 * 能添加到对话的东西：正文里的胶囊（文件、工作区引用、Skill、摘录），或一张图。放在 lib：组件层的通道
 * （`components/add-to-conversation`）与 lib 层的对象动作共用这一个形状。
 */
export type ConversationItem = Capsule | ConversationImage;
