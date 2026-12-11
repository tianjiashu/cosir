import exported from "./reply-composition-cases.json" with { type: "json" };

/**
 * 测试夹具的编排清单。生产里清单由后端推导（`projection/reply_composition.py`）；夹具没有后端，用这份同一规则的移植补上。
 * 它只服务测试，不会和后端走样：后端导出的样例（`reply-composition-cases.json`）由 `reply-composition.test.ts` 逐条
 * 核对，后端规则变了而这里没跟上就会失败。
 *
 * 夹具用 `body: true` 标出哪段文字是最终正文；`composeMessage` 读完即去掉，它不是 wire 字段。
 */

/** 工具的调用放在哪，取后端从真实注册表导出的那份；没列的都是过程里合成一行。 */
const { placements } = exported;
const placementOf = (part) => placements[part.toolName] ?? { area: "activity", card: null };
const needsAttention = (part) => part.status === "failed" || part.status === "cancelled" || Boolean(part.background);
const displayKind = (part) => part.displayData?.kind;
/** 校验用例会故意给坏形状，这里不替它们报错。 */
const deliveredKeys = (part) => (Array.isArray(part.deliverables) ? part.deliverables.map((item) => item.key) : []);

/**
 * @param {any[]} parts
 * @param {{ settled: boolean, finished: boolean, isBody: (part: any, index: number) => boolean }} facts
 */
export function composeSections(parts, { settled, finished, isBody }) {
  const calls = parts.flatMap((part, index) => (part.type === "tool-call" ? [{ part, index }] : []));
  const slots = new Map();
  const latest = new Map();
  const owners = new Map();
  for (const { part, index } of calls) {
    if (part.widget) {
      if (!slots.has(part.widget.title)) slots.set(part.widget.title, index);
      latest.set(part.widget.title, index);
    }
    for (const key of deliveredKeys(part)) owners.set(key, index);
  }
  const widgetAt = new Map([...slots].map(([title, slot]) => [slot, latest.get(title)]));
  const sections = [];
  let group = null;
  let letters = null;
  let start = 0;
  const interrupt = (kind, zone, index, at = index, extra = {}) => {
    group = null;
    start = at + 1;
    sections.push({ kind, zone, parts: [index], ...extra });
  };
  parts.forEach((part, index) => {
    if (part.type === "text") {
      if (!part.text.trim()) return;
      letters = null;
      interrupt("text", !finished || isBody(part, index) ? "body" : "process", index);
    } else if (part.type === "agent-message") {
      if (letters) {
        letters.parts.push(index);
        start = index + 1;
      } else {
        interrupt("agents", "body", index);
        letters = sections.at(-1);
      }
    } else if (part.type === "tool-call") {
      letters = null;
      const keys = deliveredKeys(part).filter((key) => owners.get(key) === index);
      if (widgetAt.has(index)) interrupt("widget", "body", widgetAt.get(index), index);
      else if (keys.length) interrupt("deliverables", "body", index, index, { keys });
      else if (placementOf(part).area === "standalone" || part.awaitingUser) interrupt("standalone", "process", index);
      else if (["activity", "content"].includes(placementOf(part).area) || needsAttention(part)) {
        if (!group) {
          group = { kind: "calls", zone: "process", parts: [], start };
          sections.push(group);
        }
        group.parts.push(index);
      }
    }
  });
  const footer = (kind, at) => at.length && sections.push({ kind, zone: "footer", parts: at });
  const cards = (card) => calls.filter(({ part }) => placementOf(part).card === card && part.status === "completed").map(({ index }) => index);
  if (settled) {
    const changed = calls.filter(({ part }) => displayKind(part) === "file-changes" && Array.isArray(part.displayData.changes));
    if (changed.some(({ part }) => part.displayData.changes.some((change) => change?.workspacePath != null))) footer("changes", changed.map(({ index }) => index));
  }
  footer("configuration", cards("configuration"));
  footer("proposals", cards("proposals"));
  const services = new Map();
  for (const { part, index } of calls) {
    const key = part.mcpSignIn && `${part.mcpSignIn.scope}:${part.mcpSignIn.server}`;
    if (key && !services.has(key)) services.set(key, index);
  }
  footer("sign-ins", [...services.values()]);
  if (settled) footer("next-step", cards("next-step").slice(-1));
  return sections;
}

/**
 * 给一条消息补上清单。总是重算：用例常把读回来的快照改几处再种回去，留着旧清单会对不上；旧清单里记的最终正文照样认。
 */
export function composeMessage(message, activity = null) {
  const bodies = new Set(message.composition?.final ? message.composition.answer : []);
  const parts = message.parts.map((part, index) => {
    if (!("body" in part)) return part;
    const { body, ...rest } = part;
    if (body) bodies.add(index);
    return rest;
  });
  if (message.role !== "assistant") return { ...message, parts, composition: null };
  const current = activity !== null && activity?.turn === message.turn && ["running", "suspended"].includes(activity.status);
  const spoken = parts.flatMap((part, index) => (part.type === "text" && part.text.trim() ? [index] : []));
  const final = message.outcome?.status === "completed" && spoken.some((index) => bodies.has(index));
  const answer = final ? spoken.filter((index) => bodies.has(index)) : spoken;
  return {
    ...message,
    parts,
    composition: { final, answer, sections: composeSections(parts, { settled: !current, finished: message.outcome != null, isBody: (_part, index) => final && answer.includes(index) }) },
  };
}

/** 给整份快照的消息补上清单。 */
export function composeState(state) {
  return { ...state, messages: state.messages.map((message) => composeMessage(message, state.activity ?? null)) };
}
