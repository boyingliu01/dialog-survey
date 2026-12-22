export interface LLMMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  /** Required on a `tool` message: which tool call this result answers. */
  tool_call_id?: string;
  /** Emitted by the model on an assistant message when it wants a tool run. */
  tool_calls?: LLMToolCall[];
}

/** One function the model may ask us to run on its behalf. */
export interface LLMToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

/** The model's request to run a tool. */
export interface LLMToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface LLMRequest {
  model?: string;
  messages: LLMMessage[];
  temperature?: number;
  max_tokens?: number;
  tools?: LLMToolDefinition[];
}

export interface LLMResponse {
  content: string;
  finishReason: string;
  toolCalls?: LLMToolCall[];
  usage?: {
    promptTokens: number;
    completionTokens: number;
  };
}

export interface LLMService {
  chat(request: LLMRequest): Promise<LLMResponse>;
  embeddings(text: string): Promise<number[]>;
}

export interface LLMOptions {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  /** Tried in order when the primary model fails; configured via env. */
  fallbackModels?: string[];
}
