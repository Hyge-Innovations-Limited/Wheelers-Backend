import { GeminiClient } from './gemini.client';
import { GroqClient } from './groq.client';
import { OpenRouterClient } from './openrouter.client';
import { walletIntentModel } from './wallet-intent';
import type { LlmChatMessage } from './types';

/**
 * What the rest of the code needs from a language model. Both providers fit
 * it, so callers depend on this and never on a vendor.
 */
export interface LlmClient {
  readonly configured: boolean;
  complete(messages: LlmChatMessage[]): Promise<string | null>;
  completeJson(messages: LlmChatMessage[]): Promise<Record<string, unknown> | null>;
  completeVisionJson(prompt: string, imageBuffer: Buffer, mimeType: string): Promise<Record<string, unknown> | null>;
}

/**
 * 'main'   — understanding a booking request, chat replies, photo checks.
 * 'intent' — the quick "what does this rider want?" reads that run on almost
 *            every message. A smaller, faster model is both enough and better
 *            (flash-lite scored 35/35 where the larger flash scored 33/35).
 */
export type LlmPurpose = 'main' | 'intent';

export interface LlmConfig {
  groqApiKey?: string;
  groqModel: string;
  timeoutMs: number;
}

// Pinned, not "-latest": an alias can change behaviour overnight. These are
// what the aliases resolved to when measured (2026-09-20).
const GEMINI_MODELS: Record<LlmPurpose, string> = {
  main: (process.env['GEMINI_MODEL'] ?? 'gemini-3.8-flash').trim(),
  intent: (process.env['GEMINI_INTENT_MODEL'] ?? 'gemini-3.5-flash-lite').trim(),
};

/** The first answers; the second only when the first cannot (an error, or no answer). */
class FallbackLlm implements LlmClient {
  constructor(
    private readonly primary: LlmClient,
    private readonly backup: LlmClient,
    private readonly label: string,
  ) {}

  get configured(): boolean {
    return this.primary.configured || this.backup.configured;
  }

  complete(messages: LlmChatMessage[]): Promise<string | null> {
    return this.firstAnswer('complete', (llm) => llm.complete(messages));
  }

  completeJson(messages: LlmChatMessage[]): Promise<Record<string, unknown> | null> {
    return this.firstAnswer('completeJson', (llm) => llm.completeJson(messages));
  }

  completeVisionJson(prompt: string, imageBuffer: Buffer, mimeType: string): Promise<Record<string, unknown> | null> {
    return this.firstAnswer('completeVisionJson', (llm) => llm.completeVisionJson(prompt, imageBuffer, mimeType));
  }

  /**
   * An error OR an empty answer from the primary sends the question to the
   * backup. If the backup is not set up, the primary's error surfaces as it
   * always did — callers already have their own no-model fallbacks.
   */
  private async firstAnswer<T>(what: string, ask: (llm: LlmClient) => Promise<T | null>): Promise<T | null> {
    if (!this.primary.configured) return ask(this.backup);
    try {
      const answer = await ask(this.primary);
      if (answer !== null || !this.backup.configured) return answer;
      console.warn(`[llm] ${this.label}: primary gave no answer — asking the backup`, { what });
    } catch (error) {
      if (!this.backup.configured) throw error;
      console.warn(`[llm] ${this.label}: primary failed — asking the backup`, {
        what,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return ask(this.backup);
  }
}

/**
 * OpenRouter's models for each job (openrouter.client.ts), pinned; read when a model is made, so a restart with new
 * values is all a change needs. Measured with `npm run llm:bench` before a change.
 */
export function openRouterModels(): { main: string; intent: string; vision: string } {
  // `npm run llm:bench` on the server, 26 Dec 2026 (24 rider messages; per million tokens in / out):
  //   anthropic/claude-haiku-5.5  24/24  1.3 s  $0.10 / $0.50   the chat's replies, where the words matter
  //   qwen/qwen4-35b-a3b          23-24  0.8 s  $0.02 / $0.15   reading what a message means, the most calls
  // An intent model set alone still follows OPENROUTER_MODEL when that is set, as before.
  const main = (process.env['OPENROUTER_MODEL'] || 'anthropic/claude-haiku-5.5').trim();
  return {
    main,
    intent: (process.env['OPENROUTER_INTENT_MODEL'] || process.env['OPENROUTER_MODEL'] || 'qwen/qwen4-35b-a3b').trim(),
    vision: (process.env['OPENROUTER_VISION_MODEL'] || main).trim(),
  };
}

/**
 * The model for a job, in order: OpenRouter (OPENROUTER_API_KEY), then Gemini (GEMINI_API_KEY), then Groq. Each one
 * answers only when those before it cannot. With no OpenRouter key this is exactly Gemini then Groq, as before; with
 * neither, Groq alone — so a missing key degrades, never breaks.
 */
export function createLlm(config: LlmConfig, purpose: LlmPurpose = 'main'): LlmClient {
  const groq = new GroqClient({
    apiKey: config.groqApiKey,
    model: purpose === 'intent' ? walletIntentModel(config.groqModel) : config.groqModel,
    timeoutMs: config.timeoutMs,
  });
  const geminiKey = process.env['GEMINI_API_KEY']?.trim();
  const behind: LlmClient = geminiKey
    ? new FallbackLlm(new GeminiClient({ apiKey: geminiKey, model: GEMINI_MODELS[purpose], timeoutMs: config.timeoutMs }), groq, purpose)
    : groq;

  const openRouterKey = process.env['OPENROUTER_API_KEY']?.trim();
  if (!openRouterKey) return behind;
  const models = openRouterModels();
  const openRouter = new OpenRouterClient({ apiKey: openRouterKey, model: models[purpose], visionModel: models.vision, timeoutMs: config.timeoutMs });
  return new FallbackLlm(openRouter, behind, `${purpose} (openrouter)`);
}

/** For the startup log: who is answering. Never the key. */
export function describeLlm(config: LlmConfig): string {
  const openRouter = Boolean(process.env['OPENROUTER_API_KEY']?.trim());
  const gemini = Boolean(process.env['GEMINI_API_KEY']?.trim());
  const groq = Boolean(config.groqApiKey);
  const before = gemini
    ? `Gemini (${GEMINI_MODELS.main} / ${GEMINI_MODELS.intent})${groq ? `, Groq backup (${config.groqModel})` : ', no backup'}`
    : groq ? `Groq only (${config.groqModel})` : null;
  if (!openRouter) return before ?? 'NONE — the bot is running on keyword rules';
  const models = openRouterModels();
  return `OpenRouter (${models.main} / ${models.intent}), then ${before ?? 'no backup'}`;
}
