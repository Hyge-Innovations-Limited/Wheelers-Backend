import type { LlmChatMessage } from './types';

/**
 * OpenRouter (Timi, 26 Dec 2026: "instead of gemini and groq … use openrouter, we will fund it"): one key, many
 * models, paid by the token. First in line when OPENROUTER_API_KEY is set; Gemini and then Groq answer only when it
 * cannot (llm.ts). Its errors never reach a rider: a failure here throws, the next model answers, and if none can,
 * the caller's own fallback reply goes out. The error is only logged, without the key.
 *
 * Models (OPENROUTER_MODEL, OPENROUTER_INTENT_MODEL, OPENROUTER_VISION_MODEL) are pinned ids, never an alias, so
 * behaviour cannot change overnight; `npm run llm:bench` scores candidates on the bot's own prompts.
 */
const OPENROUTER_CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';

export interface OpenRouterClientConfig {
  apiKey?: string;
  model: string;
  /** For photos; the chat model when unset. */
  visionModel?: string;
  timeoutMs: number;
}

interface OpenRouterResponse {
  choices?: Array<{ message?: { content?: string | null }; finish_reason?: string | null; error?: { message?: string } }>;
  error?: { message?: string; code?: number | string };
}

export class OpenRouterClient {
  constructor(private readonly config: OpenRouterClientConfig) {}

  get configured(): boolean {
    return Boolean(this.config.apiKey);
  }

  async complete(messages: LlmChatMessage[]): Promise<string | null> {
    return this.chat(this.config.model, messages, false);
  }

  async completeJson(messages: LlmChatMessage[]): Promise<Record<string, unknown> | null> {
    return parseJson(await this.chat(this.config.model, messages, true));
  }

  async completeVisionJson(prompt: string, imageBuffer: Buffer, mimeType: string): Promise<Record<string, unknown> | null> {
    const content = [
      { type: 'text', text: prompt },
      { type: 'image_url', image_url: { url: `data:${mimeType};base64,${imageBuffer.toString('base64')}` } },
    ];
    return parseJson(await this.chat(this.config.visionModel || this.config.model, [{ role: 'user', content } as unknown as LlmChatMessage], true));
  }

  private async chat(model: string, messages: LlmChatMessage[], jsonMode: boolean): Promise<string | null> {
    if (!this.config.apiKey) return null;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      // A model none of whose providers takes a setting is refused at once ("No endpoints found that can handle the
      // requested parameters"; seen 26 Dec 2026 for openai/gpt-6-luna, anthropic/claude-haiku-5.5 and
      // mistralai/mistral-5-flash, on every call). Asked again with less, and the level that answered is kept.
      for (let level = settingsLevel.get(model) ?? 0; ; level += 1) {
        const response = await fetch(OPENROUTER_CHAT_URL, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${this.config.apiKey}`,
            'content-type': 'application/json',
            // Who is calling, for OpenRouter's own records.
            'http-referer': 'https://wheelersng.com',
            'x-title': 'Wheelers',
          },
          body: JSON.stringify({ model, messages, ...settingsFor(level, jsonMode) }),
          signal: controller.signal,
        });
        const payload = (await response.json().catch(() => null)) as OpenRouterResponse | null;
        // OpenRouter can say no with a 200 too (an error object, or a choice that failed upstream).
        const failed = payload?.error?.message ?? payload?.choices?.[0]?.error?.message;
        if (response.status === 404 && /requested parameters/i.test(failed ?? '') && level < LAST_LEVEL) continue;
        if (!response.ok || failed) throw new Error(`OpenRouter ${response.status}: ${failed ?? 'request failed'}`);
        settingsLevel.set(model, level);
        const content = payload?.choices?.[0]?.message?.content?.trim();
        return content || null;
      }
    } finally {
      clearTimeout(timeout);
    }
  }
}

/** Per model, how much it was asked for the last time it answered (0 = everything). */
const settingsLevel = new Map<string, number>();
const LAST_LEVEL = 2;

/**
 * 0: low thinking, never sent back, and only providers that honour every setting (JSON mode above all).
 * 1: the same without the thinking setting. 2: no setting required; the prompt still asks for JSON, read even in fences.
 */
function settingsFor(level: number, jsonMode: boolean): Record<string, unknown> {
  return {
    temperature: jsonMode ? 0.1 : 0.4,
    // Room for a model that thinks before it answers.
    max_tokens: jsonMode ? 900 : 700,
    ...(level === 0 ? { reasoning: { effort: 'low', exclude: true } } : {}),
    ...(jsonMode && level < 2 ? { response_format: { type: 'json_object' } } : {}),
    ...(level < 2 ? { provider: { require_parameters: true } } : {}),
  };
}

/** A model's JSON, even when it wraps it in ```json fences. Null when there is none. */
function parseJson(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  const text = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    console.warn('[openrouter] the answer was not JSON', { raw: raw.slice(0, 200) });
    return null;
  }
}
