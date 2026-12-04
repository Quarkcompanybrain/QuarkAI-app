const Sentry = require('@sentry/node');
const { randomUUID } = require('crypto');
const { anthropic } = require('../../config/anthropic');
const env = require('../../config/env');
const { embedText } = require('../embeddings/openai.service');
const { searchChunks } = require('../vectorstore/atlas.service');
const { serviceAccountEmail } = require('../google/workspace.service');
const { GOOGLE_TOOLS, GOOGLE_TOOL_NAMES, googleToolsPrompt, linkedFileIds, executeGoogleTool } = require('../google/chatTools');

const SYSTEM_PROMPT = `You are Quark AI, a company-knowledge assistant. You have a get_knowledge tool that searches the user's stored knowledge base. Proactively use it for every substantive question unless it is clearly a simple greeting, small talk, or a purely general request with no possible connection to the user's organization, projects, files, decisions, or conversations. When in doubt, search first: the knowledge base may hold helpful context even if the question does not explicitly mention a file or project. You may call it more than once if the first search does not cover the question. When you use retrieved knowledge, ground the answer in it and do not contradict it. If a search turns up nothing relevant, say that no relevant stored knowledge was found, then provide a clearly-labelled general answer only when useful.`;

// Server-side fallback: if the chat model declines a request, the API retries
// it on a fallback model instead of returning a refusal.
const FALLBACK_REQUEST_OPTIONS = { headers: { 'anthropic-beta': 'server-side-fallback-2026-07-01' } };

/**
 * A project chat must answer about that project. Retrieval is already limited
 * to the project's memory, but a team WhatsApp group linked to several client
 * projects puts other clients' updates into that memory too, so the model is
 * told which client this is and to leave the others out.
 */
function projectScopePrompt(project) {
  if (!project?.name) return '';
  const description = project.description?.trim();
  return `\n\nThis conversation is inside the project "${project.name}"${description ? ` (${description})` : ''}. Answer about "${project.name}" only. Stored knowledge can include updates about other clients or brands, because some team chats cover several clients at once: leave those out, and never present another client's work as this project's. If the user explicitly asks about another client, say that this chat is scoped to "${project.name}" and suggest asking in that project instead.`;
}

const GET_KNOWLEDGE_TOOL = {
  name: 'get_knowledge',
  description:
    "Search the user's stored knowledge base (uploaded documents, plus knowledge from WhatsApp chats and email) for information relevant to a query. Use this proactively for substantive questions when stored context could help; skip only simple greetings, small talk, and clearly unrelated general questions.",
  input_schema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'A natural-language search query describing what information is needed.' },
    },
    required: ['query'],
  },
};

/**
 * Streams a Claude response, letting the model decide via the get_knowledge
 * tool whether retrieval is needed at all (e.g. "hi" never triggers a vector
 * search). Runs its own bounded agentic loop so chat.controller.js doesn't
 * need to know retrieval happened mid-stream — it only sees tokens and a
 * final `sources` list. When the server has a Google service account, the
 * model can also read and write Google Sheets and Docs the user links.
 */
async function streamAnswer({ history, orgId, scope, projectId, project = null, ownerId, onToken }) {
  const traceId = randomUUID();
  const messages = [...history];
  const collectedSources = [];
  const system = `${SYSTEM_PROMPT}${scope === 'project' ? projectScopePrompt(project) : ''}${googleToolsPrompt()}\n\nCurrent server date and time: ${new Date().toISOString()} (UTC). Use this to interpret relative dates such as today, tomorrow, and last week.`;
  const tools = serviceAccountEmail() ? [GET_KNOWLEDGE_TOOL, ...GOOGLE_TOOLS] : [GET_KNOWLEDGE_TOOL];
  const allowedFileIds = linkedFileIds(history);
  Sentry.logger.info('AI chat started', { traceId, orgId, scope, projectId, ownerId, system, history });

  try {
    // Reading a sheet, then writing it, then answering needs more rounds than search alone.
    for (let i = 0; i < 6; i++) {
      Sentry.logger.info('AI chat model request', { traceId, iteration: i + 1, messages });
      const stream = anthropic.messages.stream(
        {
          model: env.anthropicChatModel,
          // Thinking tokens count toward max_tokens, so leave room beyond the visible answer.
          max_tokens: 16000,
          thinking: { type: 'adaptive' },
          output_config: { effort: env.anthropicChatEffort },
          fallbacks: 'default',
          system,
          tools,
          messages,
        },
        FALLBACK_REQUEST_OPTIONS
      );

      stream.on('text', (delta) => onToken(delta));

      const finalMessage = await stream.finalMessage();
      Sentry.logger.info('AI chat model response', { traceId, iteration: i + 1, stopReason: finalMessage.stop_reason, responseContent: finalMessage.content, usage: finalMessage.usage });
      messages.push({ role: 'assistant', content: finalMessage.content });

      if (finalMessage.stop_reason === 'refusal') {
        const text = "I can't help with that request.";
        onToken(text);
        Sentry.logger.info('AI chat refused', { traceId, stopDetails: finalMessage.stop_details });
        return { text, sources: collectedSources };
      }

      if (finalMessage.stop_reason !== 'tool_use') {
        // With thinking and tool calls the answer can span several text blocks.
        const text = finalMessage.content.filter((block) => block.type === 'text').map((block) => block.text).join('');
        const result = { text, sources: collectedSources };
        Sentry.logger.info('AI chat completed', { traceId, result, finalMessages: messages });
        return result;
      }

      const toolResults = [];
      for (const block of finalMessage.content) {
        if (block.type !== 'tool_use') continue;
        if (GOOGLE_TOOL_NAMES.has(block.name)) {
          Sentry.logger.info('AI chat Google tool started', { traceId, iteration: i + 1, tool: block.name, input: block.input });
          const content = await executeGoogleTool(block.name, block.input, { orgId, userId: ownerId, allowedFileIds });
          Sentry.logger.info('AI chat Google tool completed', { traceId, iteration: i + 1, tool: block.name, resultLength: content.length });
          toolResults.push({ type: 'tool_result', tool_use_id: block.id, content });
          continue;
        }
        if (block.name !== 'get_knowledge') continue;
        Sentry.logger.info('AI chat knowledge retrieval started', { traceId, iteration: i + 1, input: block.input });

        const queryEmbedding = await embedText(block.input.query, { traceId, operation: 'chat_knowledge_retrieval' });
        const results = await searchChunks({ queryEmbedding, orgId, scope, projectId, ownerId, topK: 8 });

        for (const r of results) collectedSources.push({ id: r._id, filename: r.metadata?.filename, score: r.score });

        const content = results.length
          ? results.map((r, idx) => `[${idx + 1}] (from ${r.metadata?.filename || (r.metadata?.emailSubject ? `email "${r.metadata.emailSubject}"` : 'a message')})\n${r.text}`).join('\n\n')
          : 'No relevant knowledge found.';
        Sentry.logger.info('AI chat knowledge retrieval completed', { traceId, iteration: i + 1, input: block.input, results, toolResult: content });

        toolResults.push({ type: 'tool_result', tool_use_id: block.id, content });
      }
      messages.push({ role: 'user', content: toolResults });
    }
  } catch (err) {
    Sentry.captureException(err, { tags: { pipeline: 'chat_agent' }, extra: { traceId, orgId, scope, projectId, ownerId, messages, collectedSources } });
    throw err;
  }

  const result = { text: '', sources: collectedSources };
  Sentry.logger.info('AI chat stopped after iteration limit', { traceId, result, finalMessages: messages });
  return result;
}

/**
 * Short, cheap Haiku call to name a chat session from its first message —
 * mirrors what ChatGPT/Linear do so sessions are recognizable in a list
 * instead of all reading "New chat".
 */
async function generateChatTitle(firstMessage) {
  const traceId = randomUUID();
  Sentry.logger.info('AI chat title generation started', { traceId, firstMessage });
  const response = await anthropic.messages.create({
    model: env.anthropicChatTitleModel,
    max_tokens: 30,
    // A title needs no reasoning, and thinking would spend the small token budget.
    thinking: { type: 'disabled' },
    system:
      'You name chat conversations. Reply with only a short title of 3-6 words for the conversation that starts with the message below: no quotes, no trailing punctuation, no answer to the message itself.',
    messages: [{ role: 'user', content: `<first_message>\n${firstMessage}\n</first_message>` }],
  });

  const textBlock = response.content.find((block) => block.type === 'text');
  const title = textBlock?.text?.trim().replace(/^["']|["']$/g, '');
  const result = title && title.length > 0 ? title.slice(0, 80) : null;
  Sentry.logger.info('AI chat title generation completed', { traceId, responseContent: response.content, usage: response.usage, result });
  return result;
}

module.exports = { streamAnswer, generateChatTitle };
