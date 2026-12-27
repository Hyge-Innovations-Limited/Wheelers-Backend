import { createLlm } from '../LLM/llm';
import { getWhatsappConversation } from '../LLM/conversation-store';
import { eventsNow } from '../events/list';
import { answerBookingQuestion } from './booking-questions';
import { buildAnswerFacts, type AnswerEvent, type AnswerStep, type AnswerTrip } from './answer-facts';
import type { LlmClient } from '../LLM/llm';
import { smartAnswer, smartAnswersMode } from './smart-answer';
import type { MetaWhatsappRouteDeps } from './deps';

/** A message that asks something: ends with "?" or starts like a question. */
export function isQuestionText(message: string): boolean {
  const text = message.trim();
  return /\?\s*$/.test(text) || /^(what|when|where|who|why|how|is|are|can|do|does|will|would|could|should|abeg|pls|please)\b/i.test(text);
}

/** A question the facts cannot answer, with the switch on: honest, never "I did not catch that". */
export const NOT_SURE_REPLY = "Sorry, I'm not sure about that one.";

/**
 * The answer to a rider's question mid-booking, or null (the stage goes on as before).
 *
 *   BOT_SMART_ANSWERS off      today's word-pattern answer (booking-questions.ts), nothing else
 *   shadow                     today's answer is sent; the model's checked answer is only logged beside it
 *   on                         the model's checked answer; else today's; else, for a real question, NOT_SURE_REPLY
 *
 * `onlyKnownQuestions`: the model is asked only when today's patterns already see a question (the steps where an
 * unmatched message means something else: an address correction, a change asked as a question).
 * `isQuestion`: the message is a question, so a "not sure" is better than the card again.
 */
export async function answerMidBooking(
  deps: MetaWhatsappRouteDeps,
  input: {
    phone: string;
    message: string;
    trip: AnswerTrip;
    step: AnswerStep;
    onlyKnownQuestions?: boolean;
    isQuestion?: boolean;
  },
  /** For the test: a model and events of its own. */
  using: { llm?: LlmClient; events?: AnswerEvent[] } = {},
): Promise<string | null> {
  const pattern = answerBookingQuestion(input.message, {
    durationSeconds: input.trip.durationSeconds,
    distanceKm: input.trip.distanceKm,
    suggestedFareNgn: input.trip.suggestedFareNgn,
    minOfferNgn: input.trip.minOfferNgn,
    nextStep: input.step,
  });
  const mode = smartAnswersMode();
  if (mode === 'off') return pattern;
  if (input.onlyKnownQuestions ? !pattern : !input.isQuestion) return pattern;

  const facts = buildAnswerFacts({
    trip: input.trip,
    step: input.step,
    events: using.events ?? (await eventsNow().catch(() => [])),
    // The ride page books for later whenever the gateway runs with its scheduler, as it always does.
    canBookLater: true,
  });
  const recent = await getWhatsappConversation(deps.redisClient, input.phone).catch(() => []);
  const llm = using.llm ?? createLlm({ groqApiKey: deps.groqApiKey, groqModel: deps.groqModel, timeoutMs: deps.groqTimeoutMs }, 'main');
  const smart = await smartAnswer(llm, { question: input.message, facts, recent });

  if (mode === 'shadow') {
    console.info('[smart-answer] shadow', {
      step: input.step,
      question: input.message.slice(0, 200),
      sent: pattern ? pattern.slice(0, 300) : null,
      model: smart.answer ? smart.answer.slice(0, 300) : null,
      ...(smart.why ? { why: smart.why } : {}),
    });
    return pattern;
  }
  if (!smart.answer && smart.why && smart.why !== 'did_not_know') console.info('[smart-answer] fell back', { step: input.step, why: smart.why });
  return smart.answer ?? pattern ?? (input.isQuestion ? NOT_SURE_REPLY : null);
}
