import { resolveBaseUrl } from "../sources/hosts.ts";
import { transportRequest, type FetchLike } from "../sources/transport.ts";

/**
 * Provider-neutral chat interface (D6). The agent depends on this, not on a vendor SDK.
 * The LLM never computes numbers: every figure comes from a tool result.
 */
export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ToolDef {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface ChatResult {
  /** Assistant text with any <think>…</think> reasoning removed. */
  content: string | null;
  toolCalls: ToolCall[];
  finishReason: string | null;
  model: string;
  usage: { promptTokens: number | null; completionTokens: number | null };
  /** The assistant message to append to the history verbatim (keeps reasoning for multi-turn). */
  raw: ChatMessage;
}

export interface LlmClient {
  chat(args: { messages: ChatMessage[]; tools?: ToolDef[]; toolChoice?: "auto" | "none" | "required"; maxTokens?: number }): Promise<ChatResult>;
}

export const MINIMAX_DEFAULT_BASE = "https://api.minimaxi.com/v1";
export const MINIMAX_DEFAULT_MODEL = "MiniMax-M4";

export function stripThink(text: string | null | undefined): string | null {
  if (text == null) return null;
  const out = text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  return out.length > 0 ? out : null;
}

/** Replace every occurrence of `secret` in `text`. */
export function redactSecret(text: string, secret: string): string {
  return secret ? text.split(secret).join("<redacted>") : text;
}

/** MiniMax over its OpenAI-compatible /chat/completions, through the secure transport. */
export class MiniMaxClient implements LlmClient {
  readonly #key: string;
  readonly #base: string;
  readonly model: string;
  readonly #fetch: FetchLike | undefined;
  readonly #timeoutMs: number;

  constructor(opts: { apiKey: string; baseUrl?: string | undefined; model?: string | undefined; fetchImpl?: FetchLike; timeoutMs?: number }) {
    if (!opts.apiKey) throw new Error("MINIMAX_API_KEY is not configured");
    this.#key = opts.apiKey;
    this.#base = resolveBaseUrl("minimax", opts.baseUrl, MINIMAX_DEFAULT_BASE);
    this.model = opts.model || MINIMAX_DEFAULT_MODEL;
    this.#fetch = opts.fetchImpl;
    this.#timeoutMs = opts.timeoutMs ?? 90_000;
  }

  async chat(args: Parameters<LlmClient["chat"]>[0]): Promise<ChatResult> {
    const body: Record<string, unknown> = { model: this.model, messages: args.messages, max_tokens: args.maxTokens ?? 2048 };
    if (args.tools?.length) {
      body.tools = args.tools;
      body.tool_choice = args.toolChoice ?? "auto";
    }
    const res = await transportRequest<any>(
      { method: "POST", url: `${this.#base}/chat/completions`, body },
      { source: "minimax", credential: this.#key, timeoutMs: this.#timeoutMs, ...(this.#fetch ? { fetchImpl: this.#fetch } : {}) },
    );
    const b = res.body;
    // MiniMax can return HTTP 200 with a business error in base_resp.
    if (b?.base_resp && b.base_resp.status_code !== 0) {
      // Redact the key BEFORE truncating, so a cut can never leave a key fragment.
      const detail = redactSecret(String(b.base_resp.status_msg ?? ""), this.#key).slice(0, 200);
      throw new Error(`minimax error ${Number(b.base_resp.status_code)}: ${detail}`);
    }
    const choice = b?.choices?.[0];
    if (!choice?.message) throw new Error("minimax: response has no choices[0].message");
    const msg = choice.message;
    const toolCalls: ToolCall[] = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    return {
      content: stripThink(msg.content),
      toolCalls,
      finishReason: choice.finish_reason ?? null,
      model: b.model ?? this.model,
      usage: { promptTokens: b.usage?.prompt_tokens ?? null, completionTokens: b.usage?.completion_tokens ?? null },
      raw: { role: "assistant", content: msg.content ?? null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
    };
  }
}
