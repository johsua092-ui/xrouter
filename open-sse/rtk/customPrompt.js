// Custom system prompt & few-shot example injector, applied before dispatch
// across translated and passthrough request shapes without mutating shared arrays.

import { injectSystemPrompt } from "./systemInject.js";
import { FORMATS } from "../translator/formats.js";
import { ROLE, GEMINI_ROLE } from "../translator/schema/roles.js";
import { CLAUDE_BLOCK, OPENAI_BLOCK, RESPONSES_ITEM } from "../translator/schema/blocks.js";

export const MAX_CUSTOM_PROMPT_PAIRS = 50;

export function injectCustomPrompt(body, format, text, pairs) {
  const hasSystem = typeof text === "string" && !!text.trim();
  const applied = Array.isArray(pairs) && pairs.length > 0
    ? injectCustomPairs(body, format, pairs.slice(0, MAX_CUSTOM_PROMPT_PAIRS), hasSystem ? text : "")
    : false;
  if (!hasSystem) return !!applied;
  if (applied && body?.conversationState?.currentMessage?.userInputMessage) return true;
  if (format === FORMATS.COMMANDCODE && body?.params) {
    injectSystemPrompt(body.params, FORMATS.CLAUDE, text);
  } else {
    injectSystemPrompt(body, format, text);
  }
  return true;
}

function responseMessage(role, text) {
  const type = role === ROLE.USER ? RESPONSES_ITEM.INPUT_TEXT : RESPONSES_ITEM.OUTPUT_TEXT;
  return { type: RESPONSES_ITEM.MESSAGE, role, content: [{ type, text }] };
}

function textOf(message) {
  const content = message?.content ?? message?.parts;
  if (typeof content === "string") return content;
  return Array.isArray(content) && content.length === 1 ? content[0]?.text : undefined;
}

function prependPairs(target, key, pairs, buildMessage, assistantRole = ROLE.ASSISTANT) {
  const rawItems = typeof target[key] === "string" ? [responseMessage(ROLE.USER, target[key])] : target[key];
  if (!Array.isArray(rawItems) || rawItems.length === 0) return false;

  let start = 0;
  while (rawItems[start]?.role === ROLE.SYSTEM || rawItems[start]?.role === ROLE.DEVELOPER) start++;
  const first = rawItems[start];
  if (
    !first ||
    first.role === ROLE.TOOL ||
    first.type === RESPONSES_ITEM.FUNCTION_CALL_OUTPUT ||
    first.type === RESPONSES_ITEM.CUSTOM_TOOL_CALL_OUTPUT ||
    first.parts?.[0]?.functionResponse ||
    first.content?.[0]?.type === CLAUDE_BLOCK.TOOL_RESULT
  ) {
    return false;
  }

  const prefix = [];
  for (const pair of pairs) {
    if (!pair || typeof pair.user !== "string" || typeof pair.assistant !== "string") continue;
    prefix.push(buildMessage(ROLE.USER, pair.user), buildMessage(assistantRole, pair.assistant));
  }
  if (prefix.length === 0) return false;

  if (prefix.every((item, i) => rawItems[start + i]?.role === item.role && textOf(rawItems[start + i]) === textOf(item))) {
    return false;
  }

  // Allocate a shallow new array so fallback retries never mutate shared history.
  target[key] = [...rawItems.slice(0, start), ...prefix, ...rawItems.slice(start)];
  return true;
}

// Applied after session capture/replay so synthetic examples never seed conversation affinity.
function injectCustomPairs(body, format, pairs, system) {
  try {
    if (!Array.isArray(pairs) || !body || typeof body !== "object" || body.previous_response_id || body.conversation) {
      return false;
    }

    const state = body.conversationState;
    if (state?.currentMessage?.userInputMessage) {
      const history = Array.isArray(state.history) ? state.history : [];
      const { modelId } = state.currentMessage.userInputMessage;
      const prefix = [];
      for (let i = 0; i < pairs.length; i++) {
        const pair = pairs[i];
        if (!pair || typeof pair.user !== "string" || typeof pair.assistant !== "string") continue;
        prefix.push(
          { userInputMessage: { content: i === 0 && system ? `${system}\n\n${pair.user}` : pair.user, modelId } },
          { assistantResponseMessage: { content: pair.assistant } },
        );
      }
      if (prefix.length === 0) return false;
      const matches = prefix.every((turn, i) =>
        turn.userInputMessage
          ? history[i]?.userInputMessage?.content === turn.userInputMessage.content
          : history[i]?.assistantResponseMessage?.content === turn.assistantResponseMessage.content,
      );
      if (!matches) state.history = [...prefix, ...history];
      return true;
    }

    const gemini = Array.isArray(body.request?.contents) ? body.request : body;
    if (Array.isArray(gemini.contents)) {
      return prependPairs(gemini, "contents", pairs, (role, text) => ({ role, parts: [{ text }] }), GEMINI_ROLE.MODEL);
    }
    if (format === FORMATS.COMMANDCODE && Array.isArray(body.params?.messages)) {
      return prependPairs(body.params, "messages", pairs, (role, text) => ({
        role,
        content: [{ type: OPENAI_BLOCK.TEXT, text }],
      }));
    }
    if (Array.isArray(body.messages)) {
      return prependPairs(body, "messages", pairs, (role, content) => ({ role, content }));
    }
    if (typeof body.input === "string" || Array.isArray(body.input)) {
      return prependPairs(body, "input", pairs, responseMessage);
    }
    return false;
  } catch (error) {
    console.warn("[CustomPrompt] Skipped example pairs:", error?.name || error);
    return false;
  }
}
