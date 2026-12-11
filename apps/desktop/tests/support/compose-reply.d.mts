import type { TransportActivity, TransportMessage, TransportMessagePart, TransportReplySection, TransportTextPart } from "@/lib/assistant/contract";

/** 夹具里的 part：文字可以标 `body: true`，表示这段是最终正文。 */
export type FixturePart = Exclude<TransportMessagePart, TransportTextPart> | (TransportTextPart & { body?: boolean });
/** 夹具里的消息：不写 `composition`，由 `composeMessage` 补。 */
export type FixtureMessage = Omit<TransportMessage, "composition" | "parts"> & { parts: FixturePart[]; composition?: TransportMessage["composition"] };

export function composeSections(parts: readonly TransportMessagePart[], facts: { settled: boolean; finished: boolean; isBody: (part: TransportMessagePart, index: number) => boolean }): TransportReplySection[];
export function composeMessage(message: FixtureMessage, activity?: TransportActivity | null): TransportMessage;
export function composeState<State extends { messages: FixtureMessage[]; activity?: TransportActivity | null }>(state: State): Omit<State, "messages"> & { messages: TransportMessage[] };
