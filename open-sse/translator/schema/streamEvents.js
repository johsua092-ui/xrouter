// Streaming event "type" discriminators that the empty-stream peek must read.
// Fixed per client format, pure data (no logic).

// OpenAI Responses API SSE events (client format of /v1/responses).
// Every one of these starts with RESPONSES_EVENT_PREFIX.
export const RESPONSES_EVENT_PREFIX = "response.";
export const RESPONSES_EVENT = {
  OUTPUT_ITEM_ADDED: "response.output_item.added",
  OUTPUT_ITEM_DONE: "response.output_item.done",
  OUTPUT_TEXT_DELTA: "response.output_text.delta",
  OUTPUT_TEXT_DONE: "response.output_text.done",
  FUNCTION_CALL_ARGUMENTS_DELTA: "response.function_call_arguments.delta",
  CUSTOM_TOOL_CALL_INPUT_DELTA: "response.custom_tool_call_input.delta",
  COMPLETED: "response.completed",
  INCOMPLETE: "response.incomplete",
  FAILED: "response.failed",
};
