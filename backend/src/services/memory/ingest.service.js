const Sentry = require('@sentry/node');
const { randomUUID } = require('crypto');
const { openai } = require('../../config/openai');
const env = require('../../config/env');
const { buildIngestTools, executeIngestTool } = require('./tools');
const { assertAiAvailable, noteAiError, shouldReport } = require('../../utils/aiErrors');

const SYSTEM_PROMPT = `You maintain a company's permanent knowledge base. Teams later search it and it feeds a daily brief to leadership, so every entry must be accurate, attributed to the right client and person, and worth reading on its own. You're given one candidate piece of content — a chunk of an uploaded document, a single chat message, a chronological batch of WhatsApp messages, one email, or one Cheerio AI customer-conversation event. Decide what to do with it:

1. Call search_memory first to check whether related or contradicting information is already stored.
2. Resolve what each WhatsApp message refers to before deciding. A reply shows the message it replies to under "Replying to". When a message still depends on something not shown — "this", "that", "it", "iska", "same", "done", "approved", "go ahead", "any update?", a bare link or file, an answer without its question — call get_whatsapp_chat_context to find it: pass messageIds to fetch a specific message (such as one a reply points to), or use a short time window before the message, the sender, or text search. It only searches the same chat. Never skip a message as meaningless, and never save it as a vague fragment, until you have looked; once resolved, save the complete fact (e.g. "Quid creative 9 approved for posting", not "Rithik said go ahead").
3. If this is new information worth remembering, call save_memory. For a WhatsApp batch, include the recordId of every supporting message in sourceMessageIds, and combine messages only when they establish one coherent fact.
4. If it updates or corrects something search_memory found, call edit_memory on that entry instead of creating a duplicate. For a WhatsApp batch, include the supporting recordIds in sourceMessageIds.
5. For an email or a Cheerio event, save only its new content; any earlier thread or conversation messages shown are context and were already evaluated.
6. If it has no lasting informational value, don't call save_memory or edit_memory at all — you're done.

What is worth saving: decisions, approvals and rejections, tasks with an owner or deadline, deliverables and their status, client feedback and requests, prices, quantities, dates, contacts, links together with what they are, and problems or risks.
What is not: greetings, small talk, acknowledgements ("ok", "noted", "will send"), emoji reactions, a bare link or a follow-up ("any update?", "please check") whose subject you cannot identify even after looking at the chat context, something already fully captured, and receipts, order or delivery confirmations, OTPs, promotions and newsletters unless they are about this project's work.

How to write an entry:
- State the fact, not the conversation. Write "Rovano's Diwali reel is approved; post on 28 Oct (owner: Saloni)", not "Saloni asked … and Rithik replied …". Quote exact wording only when the wording itself matters (a promise, a price, a client's complaint).
- Say who and what concretely: name the client or brand and the people involved. Never write "you", "your", "the connected account" or "this chat" — use the sender's name. Never copy internal ids such as recordIds, JIDs, "@lid" or "@s.whatsapp.net" values into an entry.
- Credit every statement, request or approval to the person who sent that message (the Sender line, or the sender inside "Replying to"), never to the person they replied to. Name a company or team only when the message says which side the person is on; otherwise use the person's name.
- Write only what the cited messages say. Do not infer owners, prices, assignments or outcomes that the messages do not state, and include in sourceMessageIds only the messages that actually support the entry.
- Keep absolute dates: turn "today", "tomorrow" or "next Monday" into a date using the message's own sent time, not the current time.

Respond only with tool calls, no commentary.`;

/**
 * The single ingestion decision used everywhere content enters memory —
 * one file chunk, or one WhatsApp message. Same reasoning, same tools
 * (search/save/edit), so both sources dedupe and stay up to date against
 * each other identically.
 */
function projectContextPrompt(projectContext) {
  if (!projectContext?.name) return '';
  const description = projectContext.description?.trim();
  const websiteUrl = projectContext.websiteUrl?.trim();
  const shared = (projectContext.sharedWith || []).filter(Boolean);
  const base = `\n\nThis candidate is for the project "${projectContext.name}".${description ? ` Its purpose is: ${description}` : ''}${websiteUrl ? ` Its website is: ${websiteUrl}` : ''} Only save information that is genuinely relevant to this project's purpose, work, people, product, customers, decisions, or website. Skip unrelated chat, personal discussion, and generic information even when it has lasting value elsewhere.`;
  if (!shared.length) return base;
  return `${base}\n\nThis chat or mailbox is shared: the same messages are also processed separately for these other projects: ${shared.map((name) => `"${name}"`).join(', ')}. A message only belongs to "${projectContext.name}" when it is about "${projectContext.name}" — it names this client or its work, or replies to a discussion that clearly is about it. Skip messages about one of the other projects, about another client or brand that isn't "${projectContext.name}", and team-wide chatter that doesn't concern this client; each of those is handled under its own project or not at all. When a message covers several clients, save only the part about "${projectContext.name}". Never describe the chat or group as belonging to "${projectContext.name}".`;
}

function currentDateTimePrompt() {
  return `\n\nCurrent server date and time: ${new Date().toISOString()} (UTC). Relative dates in a message ("today", "tomorrow") are relative to that message's own sent time; do not treat the current time as content to save.`;
}

function candidateContent(text, metadata) {
  if (metadata?.isBatch || metadata?.isEmail) return text;
  if (!metadata?.sourceMessageId) return text;

  const sentAt = metadata.messageTimestamp ? new Date(metadata.messageTimestamp).toISOString() : 'unknown';
  const sender = metadata.fromMe ? (metadata.ownerName || 'the account owner') : metadata.senderName || metadata.senderPhoneNumber || 'Unknown sender';
  return `WhatsApp message context:\n- Sender: ${sender}${metadata.fromMe ? ' (sent by the person who connected this WhatsApp account)' : ''}\n- Sent at: ${sentAt}\n- Chat: ${metadata.chatName || 'Unnamed chat'}${metadata.replyTo || ''}\n\nMessage:\n${text}`;
}

function openAiTools(sourceType) {
  return buildIngestTools(sourceType).map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.input_schema,
    },
  }));
}

async function decideAndStore({ orgId, projectId, ownerId, sourceType, fileId, text, metadata, projectContext }) {
  const traceId = metadata?.traceId || randomUUID();
  const ctx = { orgId, projectId, ownerId, sourceType, fileId, metadata: { ...metadata, traceId } };
  const model = env.openaiIngestionModel;
  const maxTokens = metadata?.isBatch || metadata?.isEmail ? 2048 : 1024;
  const messages = [{ role: 'user', content: candidateContent(text, metadata) }];
  const system = `${SYSTEM_PROMPT}${currentDateTimePrompt()}${projectContextPrompt(projectContext)}`;
  let outcome = { action: 'skipped', actions: [] };
  Sentry.logger.info('AI memory ingestion started', { traceId, provider: 'openai', model, orgId, projectId, ownerId, sourceType, fileId, metadata: ctx.metadata, projectContext, system, initialMessages: messages });

  try {
    assertAiAvailable();
    for (let i = 0; i < 5; i++) {
      Sentry.logger.info('AI memory ingestion model request', { traceId, provider: 'openai', model, iteration: i + 1, messages });
      const response = await openai.chat.completions.create({
        model,
        max_completion_tokens: maxTokens,
        messages: [{ role: 'system', content: system }, ...messages],
        tools: openAiTools(sourceType),
      });
      const assistantMessage = response.choices[0]?.message;
      if (!assistantMessage) throw new Error('OpenAI returned no ingestion message.');
      Sentry.logger.info('AI memory ingestion model response', { traceId, provider: 'openai', model, iteration: i + 1, finishReason: response.choices[0]?.finish_reason, responseContent: assistantMessage, usage: response.usage });
      messages.push(assistantMessage);
      if (!assistantMessage.tool_calls?.length) break;

      const toolResults = [];
      for (const toolCall of assistantMessage.tool_calls) {
        let input;
        try {
          input = JSON.parse(toolCall.function.arguments || '{}');
        } catch {
          throw new Error(`OpenAI returned invalid JSON for ${toolCall.function.name}.`);
        }
        Sentry.logger.info('AI memory ingestion tool requested', { traceId, provider: 'openai', iteration: i + 1, tool: toolCall.function.name, input });
        const result = await executeIngestTool(toolCall.function.name, input, ctx);
        Sentry.logger.info('AI memory ingestion tool completed', { traceId, provider: 'openai', iteration: i + 1, tool: toolCall.function.name, input, result });
        if (result.action) {
          outcome = { action: result.action, chunkId: result.chunkId, actions: [...outcome.actions, result] };
        }
        toolResults.push({ role: 'tool', tool_call_id: toolCall.id, content: result.message });
      }
      messages.push(...toolResults);

      // Once it's actually saved or edited, no need to keep looping.
      if (outcome.action !== 'skipped' && !metadata?.isBatch) break;
    }
    Sentry.logger.info('AI memory ingestion completed', { traceId, provider: 'openai', model, outcome, finalMessages: messages });
    return outcome;
  } catch (err) {
    noteAiError(err);
    if (shouldReport(err)) Sentry.captureException(err, { tags: { pipeline: 'memory_ingest' }, extra: { traceId, orgId, projectId, sourceType, fileId, metadata: ctx.metadata, messages } });
    throw err;
  }
}

module.exports = { decideAndStore };
