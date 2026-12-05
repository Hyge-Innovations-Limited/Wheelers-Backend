/**
 * The Add / Leave out buttons under a new event the events worker found (apps/api-gateway/src/events/worker.ts).
 * The Telegram bot (watchdog.mjs) hands every button tap here. Kept apart from the bot so it can be tested
 * (test/events-worker.test.js): what it needs from outside comes in as `deps`.
 *
 *   deps.isMember(chat)        is this chat one of the team's
 *   deps.decide(id, yes, by)   the gateway's POST /events/decide: { changed, status, name, by } or null
 *   deps.api(method, body)     one Telegram Bot API call
 *
 * The first tap decides; a later one is told who did. After a tap the two buttons become one line saying what
 * happened, so nobody answers twice.
 */
const TAP = /^ev:([yn]):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** Is this tap one of ours (so the bot does not treat it as anything else). */
export const isEventButton = (query) => typeof query?.data === 'string' && query.data.startsWith('ev:');

const outcome = (result) => {
  if (!result) return 'That event is no longer kept.';
  const by = result.by && result.by !== 'listed by hand' ? ` by ${result.by}` : '';
  if (result.status === 'LIVE') return `✅ Added${by}`;
  if (result.status === 'SKIPPED') return `❌ Left out${by}`;
  if (result.status === 'GONE') return '🚫 No longer on the ticket site';
  return 'Not answered yet. Try again.';
};

export async function eventButton(query, deps) {
  const chat = String(query?.message?.chat?.id ?? '');
  const reply = (text) => deps.api('answerCallbackQuery', { callback_query_id: query.id, ...(text ? { text } : {}) }).catch(() => undefined);
  const tap = TAP.exec(String(query?.data ?? ''));
  // The line left after an answer is a button too: tapping it does nothing.
  if (!tap) { await reply(''); return null; }
  if (!chat || !deps.isMember(chat)) { await reply('Only the Wheelers team can answer this.'); return null; }
  const who = [query.from?.first_name, query.from?.last_name].filter(Boolean).join(' ').slice(0, 60) || 'the team';
  let result;
  try {
    result = await deps.decide(tap[2], tap[1] === 'y', who);
  } catch {
    await reply('Could not save that. Try again in a minute.');
    return null;
  }
  const said = outcome(result);
  await reply(said);
  // The buttons stay only when nothing was decided, so the tap can be made again.
  if (!result || result.status !== 'FOUND') {
    await deps.api('editMessageReplyMarkup', {
      chat_id: chat,
      message_id: query.message.message_id,
      reply_markup: { inline_keyboard: [[{ text: said.slice(0, 60), callback_data: 'ev:done' }]] },
    }).catch(() => undefined);
  }
  return result;
}
