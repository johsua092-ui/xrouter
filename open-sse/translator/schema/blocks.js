// Content-block "type" discriminators — fixed per format. Pure data (no logic).

// OpenAI chat content blocks + tool_call wrapper.
export const OPENAI_BLOCK = {
  TEXT: "text",
  IMAGE_URL: "image_url",
  IMAGE: "image",
  INPUT_AUDIO: "input_audio",
  AUDIO_URL: "audio_url",
  FILE: "file",
  FUNCTION: "function",
};

// Claude content blocks.
export const CLAUDE_BLOCK = {
  TEXT: "text",
  IMAGE: "image",
  DOCUMENT: "document",
  TOOL_USE: "tool_use",
  TOOL_RESULT: "tool_result",
  THINKING: "thinking",
  REDACTED_THINKING: "redacted_thinking",
  SERVER_TOOL_USE: "server_tool_use",
  WEB_SEARCH_TOOL_RESULT: "web_search_tool_result",
};

// Private key in the per-request tool name map; wire names can only be strings.
export const RESPONSES_NAMESPACES = Symbol("responses.namespaces");
export const RESPONSES_TOOL = {
  FUNCTION: OPENAI_BLOCK.FUNCTION,
  CUSTOM: "custom",
  NAMESPACE: "namespace",
};

// OpenAI Responses API item types.
export const RESPONSES_ITEM = {
  MESSAGE: "message",
  FUNCTION_CALL: "function_call",
  FUNCTION_CALL_OUTPUT: "function_call_output",
  CUSTOM_TOOL_CALL: "custom_tool_call",
  CUSTOM_TOOL_CALL_OUTPUT: "custom_tool_call_output",
  ADDITIONAL_TOOLS: "additional_tools",
  REASONING: "reasoning",
  MCP_APPROVAL_REQUEST: "mcp_approval_request",
  OUTPUT_TEXT: "output_text",
  INPUT_TEXT: "input_text",
  INPUT_IMAGE: "input_image",
  SUMMARY_TEXT: "summary_text",
};

// Claude Messages streaming event names (the `type` field of each SSE frame).
export const CLAUDE_EVENT = {
  MESSAGE_START: "message_start",
  MESSAGE_DELTA: "message_delta",
  MESSAGE_STOP: "message_stop",
  MESSAGE_STOP: "message_stop",
  CONTENT_BLOCK_START: "content_block_start",
  CONTENT_BLOCK_DELTA: "content_block_delta",
  CONTENT_BLOCK_STOP: "content_block_stop",
  PING: "ping",
  ERROR: "error",
};

// Claude `content_block_delta` discriminators (`delta.type`).
export const CLAUDE_DELTA = {
  TEXT: "text_delta",
  THINKING: "thinking_delta",
  INPUT_JSON: "input_json_delta",
  SIGNATURE: "signature_delta",
};

// OpenAI Responses API streaming event names.
export const RESPONSES_EVENT = {
  CREATED: "response.created",
  OUTPUT_ITEM_ADDED: "response.output_item.added",
  OUTPUT_TEXT_DELTA: "response.output_text.delta",
  REASONING_SUMMARY_TEXT_DELTA: "response.reasoning_summary_text.delta",
  REASONING_TEXT_DELTA: "response.reasoning_text.delta",
  FUNCTION_CALL_ARGS_DELTA: "response.function_call_arguments.delta",
  OUTPUT_ITEM_DONE: "response.output_item.done",
  COMPLETED: "response.completed",
  FAILED: "response.failed",
  DONE: "response.done",
};

// Valid OpenAI block types (used by filterToOpenAIFormat).

export const VALID_OPENAI_CONTENT_TYPES = [
  OPENAI_BLOCK.TEXT, OPENAI_BLOCK.IMAGE_URL, OPENAI_BLOCK.IMAGE, OPENAI_BLOCK.INPUT_AUDIO, OPENAI_BLOCK.AUDIO_URL, OPENAI_BLOCK.FILE,
];
export const VALID_OPENAI_MESSAGE_TYPES = [
  OPENAI_BLOCK.TEXT, OPENAI_BLOCK.IMAGE_URL, OPENAI_BLOCK.IMAGE, "tool_calls", CLAUDE_BLOCK.TOOL_RESULT,
];

// Recognize opaque data only at protocol-defined positions, never in arbitrary tool arguments.
export const REASONING_DETAIL = { TEXT: "reasoning.text", ENCRYPTED: "reasoning.encrypted" };
export const THINKING_FIELD = {
  SIGNATURE: "signature",
  DATA: "data",
  ENCRYPTED: "encrypted_content",
  LEGACY_ENCRYPTED: "reasoning_encrypted_content",
  THOUGHT: "thought_signature",
  THOUGHT_CAMEL: "thoughtSignature",
};
export const CLAUDE_SIGNATURE_FIELDS = new Map([
  [CLAUDE_BLOCK.THINKING, THINKING_FIELD.SIGNATURE],
  [CLAUDE_BLOCK.REDACTED_THINKING, THINKING_FIELD.DATA],
]);
export const DETAIL_SIGNATURE_FIELDS = new Map([
  [REASONING_DETAIL.TEXT, THINKING_FIELD.SIGNATURE],
  [REASONING_DETAIL.ENCRYPTED, THINKING_FIELD.DATA],
]);
export const THOUGHT_FIELDS = [THINKING_FIELD.THOUGHT_CAMEL, THINKING_FIELD.THOUGHT];

// Chat signatures can arrive in fragments or as whole values alongside reasoning text.
export const CHAT_SIGNATURE = {
  fields: [
    { key: "reasoning_signature" },
    { key: "reasoning_opaque", replace: true, withContent: true },
    { key: THINKING_FIELD.ENCRYPTED, replace: true, withContent: true, rejectConflict: true },
  ],
  content: "reasoning_content",
  details: "reasoning_details",
  blocks: "thinking_blocks",
  toolPaths: [["extra_content", "google"], ["provider_specific_fields"], [OPENAI_BLOCK.FUNCTION]],
  idDelimiter: "__thought__",
};

// Strip-only aliases are not replayable. Generic data is private only on the typed blocks above.
export const PRIVATE_REASONING_FIELDS = new Set([
  ...CHAT_SIGNATURE.fields.map(({ key }) => key), ...THOUGHT_FIELDS, THINKING_FIELD.SIGNATURE,
  THINKING_FIELD.LEGACY_ENCRYPTED, "redactedContent", "reasoningOpaque", "reasoningEncryptedContent", "redactedData",
]);
