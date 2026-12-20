/**
 * Protocol projection and host LLM bridge for the independent API gateway.
 *
 * This module is self-contained. It translates the three public wire formats
 * used by local clients into the generic host `llm.stream` call and renders
 * the host stream back as OpenAI Chat, OpenAI Responses or Anthropic Messages
 * data.
 *
 * @module lib/runtime-protocol
 */

import crypto from 'node:crypto';

const CHAT_PATHS = new Set(['/v1/chat/completions', '/chat/completions']);
const RESPONSE_PATHS = new Set(['/v1/responses', '/responses']);
const MESSAGE_PATHS = new Set(['/v1/messages', '/messages']);
const TOKEN_COUNT_PATHS = new Set(['/v1/messages/count_tokens', '/messages/count_tokens']);

export function countGatewayTokens(body) {
  const text = JSON.stringify(body ?? {});
  return { input_tokens: Math.ceil(Buffer.byteLength(text) / 4) };
}

export function usageToOpenAi(usage) {
  if (!usage) return undefined;
  const input = usage.inputTokens ?? 0;
  const cached = usage.cacheReadTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  return {
    prompt_tokens: input + cached,
    completion_tokens: output,
    total_tokens: input + cached + output,
    prompt_tokens_details: { cached_tokens: cached },
    completion_tokens_details: { reasoning_tokens: usage.reasoningTokens ?? 0 },
  };
}

function numberOr(value, ...fallbacks) {
  if (Number.isFinite(value)) return value;
  for (const item of fallbacks) if (Number.isFinite(item)) return item;
  return undefined;
}

function textContent(value) {
  if (typeof value === 'string') return value === '' ? [] : [{ type: 'text', text: value }];
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const part of value) {
    if (typeof part === 'string') {
      if (part !== '') out.push({ type: 'text', text: part });
      continue;
    }
    const text = part?.text ?? part?.input_text ?? part?.output_text;
    if (typeof text === 'string' && text !== '') out.push({ type: 'text', text });
  }
  return out;
}

function normalizeTools(body) {
  if (!Array.isArray(body?.tools)) return [];
  return body.tools.map(tool => ({
    name: tool?.name ?? tool?.function?.name,
    description: String(tool?.description ?? tool?.function?.description ?? ''),
    parameters: tool?.parameters ?? tool?.function?.parameters ?? { type: 'object', properties: {} },
  })).filter(tool => typeof tool.name === 'string' && tool.name.trim() !== '');
}

function openAiMessages(body, responses) {
  const source = responses
    ? typeof body?.input === 'string'
      ? [{ role: 'user', content: body.input }]
      : Array.isArray(body?.input) ? body.input : []
    : Array.isArray(body?.messages) ? body.messages : [];
  const out = [];
  for (const row of source) {
    if (typeof row === 'string') {
      out.push({ role: 'user', content: [{ type: 'text', text: row }] });
      continue;
    }
    if (row?.type === 'function_call') {
      out.push({
        role: 'assistant',
        content: [],
        toolCalls: [{ id: String(row.call_id ?? ''), name: String(row.name ?? ''), arguments: String(row.arguments ?? '{}') }],
        source: { kind: 'model', provider: 'gateway', model: String(body.model ?? '') },
      });
      continue;
    }
    if (row?.type === 'function_call_output') {
      out.push({ role: 'tool', toolCallId: String(row.call_id ?? ''), content: [{ type: 'text', text: String(row.output ?? '') }] });
      continue;
    }
    const role = row?.role ?? 'user';
    const content = textContent(row?.content);
    if (role === 'tool') {
      out.push({ role: 'tool', toolCallId: String(row.tool_call_id ?? ''), content });
      continue;
    }
    if (role === 'assistant' && Array.isArray(row.tool_calls)) {
      for (const call of row.tool_calls) {
        content.push({
          type: 'tool-call',
          id: String(call?.id ?? ''),
          name: String(call?.function?.name ?? ''),
          arguments: String(call?.function?.arguments ?? '{}'),
        });
      }
    }
    out.push({
      role,
      content,
      ...(role === 'assistant' ? { source: { kind: 'model', provider: 'gateway', model: String(body.model ?? '') } } : {}),
    });
  }
  return out;
}

function anthropicProjection(body) {
  const messages = [];
  const system = typeof body?.system === 'string' && body.system !== '' ? body.system : undefined;
  for (const row of Array.isArray(body?.messages) ? body.messages : []) {
    const role = row?.role === 'assistant' ? 'assistant' : 'user';
    const raw = typeof row?.content === 'string' ? [{ type: 'text', text: row.content }] : Array.isArray(row?.content) ? row.content : [];
    const content = [];
    for (const part of raw) {
      if (part?.type === 'text' && typeof part.text === 'string') content.push({ type: 'text', text: part.text });
      if (part?.type === 'image' && typeof part.source?.data === 'string') {
        content.push({ type: 'image', data: part.source.data, mediaType: String(part.source.media_type ?? 'image/png') });
      }
      if (role === 'assistant' && part?.type === 'tool_use') {
        content.push({ type: 'tool-call', id: String(part.id ?? ''), name: String(part.name ?? ''), arguments: JSON.stringify(part.input ?? {}) });
      }
      if (role === 'user' && part?.type === 'tool_result') {
        content.push({ type: 'text', text: typeof part.content === 'string' ? part.content : JSON.stringify(part.content ?? '') });
      }
    }
    messages.push({ role, content, ...(role === 'assistant' ? { source: { kind: 'model', provider: 'gateway', model: String(body.model ?? '') } } : {}) });
  }
  return { messages, system };
}

function extractRequest(request) {
  const body = request.body ?? {};
  const isAnthropic = MESSAGE_PATHS.has(request.pathname) || TOKEN_COUNT_PATHS.has(request.pathname);
  const responses = RESPONSE_PATHS.has(request.pathname);
  const projected = isAnthropic ? anthropicProjection(body) : { messages: openAiMessages(body, responses), system: undefined };
  const instructions = typeof body.instructions === 'string' && body.instructions !== '' ? body.instructions : undefined;
  return {
    model: String(body.model ?? ''),
    messages: projected.messages,
    system: projected.system ?? instructions,
    tools: normalizeTools(body),
    maxTokens: numberOr(body.max_tokens, body.max_output_tokens),
    temperature: numberOr(body.temperature),
    reasoningEffort: typeof body.reasoning_effort === 'string' ? body.reasoning_effort.trim() || undefined : undefined,
    stream: body.stream === true,
    isAnthropic,
    responses,
    body,
  };
}

function fold(outcome, chunk) {
  switch (chunk?.type) {
    case 'text-delta':
      outcome.text += String(chunk.text ?? '');
      break;
    case 'reasoning-delta':
      outcome.reasoning += String(chunk.text ?? '');
      break;
    case 'tool-call-delta': {
      let call = outcome.toolCalls.find(item => item.index === chunk.index);
      if (call === undefined) {
        call = { index: Number.isFinite(chunk.index) ? chunk.index : outcome.toolCalls.length, id: '', name: '', arguments: '' };
        outcome.toolCalls.push(call);
      }
      if (chunk.id) call.id = String(chunk.id);
      if (chunk.name) call.name = String(chunk.name);
      call.arguments += String(chunk.argumentsDelta ?? '');
      break;
    }
    case 'block-end':
      if (chunk.block?.type === 'tool-call') {
        let call = outcome.toolCalls.find(item => item.index === chunk.index);
        if (call === undefined) {
          call = { index: Number.isFinite(chunk.index) ? chunk.index : outcome.toolCalls.length, id: '', name: '', arguments: '' };
          outcome.toolCalls.push(call);
        }
        if (typeof chunk.block.id === 'string') call.id = chunk.block.id;
        if (typeof chunk.block.name === 'string') call.name = chunk.block.name;
        if (typeof chunk.block.arguments === 'string') call.arguments = chunk.block.arguments;
      }
      break;
    case 'usage':
      outcome.usage = chunk.usage;
      break;
    case 'finish':
      if (chunk.reason?.kind === 'max-tokens') outcome.truncated = true;
      if (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted') outcome.error = chunk.reason?.failure?.message ?? 'model call failed';
      break;
    default:
      break;
  }
  return outcome;
}

function orderedToolCalls(outcome) {
  return [...outcome.toolCalls]
    .sort((a, b) => a.index - b.index)
    .map((call, i) => ({ ...call, wireIndex: i, id: call.id || `call_${i}` }));
}

function sendSse(res, data) {
  if (!res.destroyed) res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function sendResponseEvent(res, event, data) {
  if (!res.destroyed) res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
}

function json(res, status, value, headers = {}) {
  const body = JSON.stringify(value);
  res.writeHead(status, { ...headers, 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' });
  res.end(body);
}

function finishReason(outcome) {
  if (outcome.toolCalls.length > 0) return 'tool_calls';
  if (outcome.truncated) return 'length';
  return 'stop';
}

function chatResponder(outcome, id, model, request) {
  return (res, parsed) => {
    const created = Math.floor(Date.now() / 1000);
    if (!parsed.stream) {
      const calls = orderedToolCalls(outcome);
      json(res, 200, {
        id,
        object: 'chat.completion',
        created,
        model,
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: outcome.text === '' ? null : outcome.text,
            ...(calls.length ? { tool_calls: calls.map(call => ({ id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments || '{}' } })) } : {}),
          },
          finish_reason: finishReason(outcome),
        }],
        usage: usageToOpenAi(outcome.usage) ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      });
      return;
    }
    request.openStreamHeaders();
    sendSse(res, { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });
    const calls = orderedToolCalls(outcome);
    for (const call of calls) {
      sendSse(res, { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { tool_calls: [{ index: call.wireIndex, id: call.id, type: 'function', function: { name: call.name, arguments: '' } }] }, finish_reason: null }] });
      sendSse(res, { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { tool_calls: [{ index: call.wireIndex, function: { arguments: call.arguments || '{}' } }] }, finish_reason: null }] });
    }
    sendSse(res, { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: finishReason(outcome) }] });
    res.write('data: [DONE]\n\n');
    res.end();
  };
}

function responsesResponder(outcome, id, model, request) {
  return (res, parsed) => {
    const created = Math.floor(Date.now() / 1000);
    const status = outcome.truncated ? 'incomplete' : 'completed';
    const calls = orderedToolCalls(outcome);
    const output = [
      ...(outcome.text ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: outcome.text }] }] : []),
      ...calls.map(call => ({ type: 'function_call', call_id: call.id, name: call.name, arguments: call.arguments || '{}' })),
    ];
    const usage = outcome.usage ? {
      input_tokens: outcome.usage.inputTokens ?? 0,
      output_tokens: outcome.usage.outputTokens ?? 0,
      total_tokens: (outcome.usage.inputTokens ?? 0) + (outcome.usage.outputTokens ?? 0),
      input_tokens_details: { cached_tokens: outcome.usage.cacheReadTokens ?? 0 },
      output_tokens_details: { reasoning_tokens: outcome.usage.reasoningTokens ?? 0 },
    } : undefined;
    if (!parsed.stream) {
      json(res, 200, { id, object: 'response', created_at: created, model, status, output, usage, ...(outcome.truncated ? { incomplete_details: { reason: 'max_output_tokens' } } : {}) });
      return;
    }
    request.openStreamHeaders();
    sendResponseEvent(res, 'response.created', { response: { id, object: 'response', created_at: created, model, status: 'in_progress', output: [] } });
    let outputIndex = 0;
    if (outcome.text) {
      sendResponseEvent(res, 'response.output_item.added', { output_index: outputIndex, item: { type: 'message', role: 'assistant', item_id: `msg_${outputIndex}`, content: [] } });
      sendResponseEvent(res, 'response.output_text.delta', { item_id: `msg_${outputIndex}`, output_index: outputIndex, delta: outcome.text });
      outputIndex += 1;
    }
    for (const call of calls) {
      sendResponseEvent(res, 'response.output_item.added', { output_index: outputIndex, item: { type: 'function_call', item_id: `fc_${outputIndex}`, call_id: call.id, name: call.name, arguments: '' } });
      sendResponseEvent(res, 'response.function_call_arguments.delta', { item_id: `fc_${outputIndex}`, output_index: outputIndex, delta: call.arguments || '{}' });
      outputIndex += 1;
    }
    sendResponseEvent(res, 'response.completed', { response: { id, object: 'response', created_at: created, model, status, output, usage, ...(outcome.truncated ? { incomplete_details: { reason: 'max_output_tokens' } } : {}) } });
    res.end();
  };
}

function safeJson(text) {
  try { return JSON.parse(text || '{}'); } catch { return {}; }
}

function messagesResponder(outcome, id, model, request) {
  return (res, parsed) => {
    const stopReason = outcome.truncated ? 'max_tokens' : outcome.toolCalls.length > 0 ? 'tool_use' : 'end_turn';
    const content = [
      ...(outcome.reasoning ? [{ type: 'thinking', thinking: outcome.reasoning }] : []),
      ...(outcome.text ? [{ type: 'text', text: outcome.text }] : []),
      ...orderedToolCalls(outcome).map(call => ({ type: 'tool_use', id: call.id, name: call.name, input: safeJson(call.arguments) })),
    ];
    const usage = { input_tokens: outcome.usage?.inputTokens ?? 0, output_tokens: outcome.usage?.outputTokens ?? 0 };
    if (!parsed.stream) {
      json(res, 200, { id, type: 'message', role: 'assistant', content, model, stop_reason: stopReason, usage });
      return;
    }
    request.openStreamHeaders();
    const write = data => { if (!res.destroyed) res.write(`data: ${JSON.stringify(data)}\n\n`); };
    write({ type: 'message_start', message: { id, type: 'message', role: 'assistant', content: [], model, usage: { input_tokens: usage.input_tokens, output_tokens: 0 } } });
    let index = 0;
    if (outcome.reasoning) {
      write({ type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '' } });
      write({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: outcome.reasoning } });
      write({ type: 'content_block_stop', index });
      index += 1;
    }
    if (outcome.text) {
      write({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
      write({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: outcome.text } });
      write({ type: 'content_block_stop', index });
      index += 1;
    }
    for (const call of orderedToolCalls(outcome)) {
      write({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} } });
      write({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: call.arguments || '{}' } });
      write({ type: 'content_block_stop', index });
      index += 1;
    }
    write({ type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: usage.output_tokens } });
    write({ type: 'message_stop' });
    res.end();
  };
}

function responderFor(pathname, outcome, id, model, request) {
  if (MESSAGE_PATHS.has(pathname)) return messagesResponder(outcome, id, model, request);
  if (RESPONSE_PATHS.has(pathname)) return responsesResponder(outcome, id, model, request);
  return chatResponder(outcome, id, model, request);
}

/**
 * Create the gateway completion callback. The returned function performs one
 * host LLM call and serializes the folded result in the caller's protocol.
 */
export function createHostGatewayComplete(ctx, options = {}) {
  const defaultSelection = options.defaultSelection ?? (() => undefined);
  return async (request) => {
    const llm = typeof ctx.get === 'function' ? ctx.get('llm') : ctx.llm;
    if (llm === undefined) throw Object.assign(new Error('the host llm service is not mounted'), { statusCode: 503 });
    if (TOKEN_COUNT_PATHS.has(request.pathname)) {
      json(request.res, 200, countGatewayTokens(request.body));
      return { text: '', toolCalls: [], usage: undefined, truncated: false, error: undefined };
    }
    const parsed = extractRequest(request);
    const selection = defaultSelection() ?? {};
    let model = parsed.model || String(selection.model ?? '');
    if (model === '') throw Object.assign(new Error('`model` is required'), { statusCode: 400 });
    // `model@provider` pins the provider for model ids exposed by several
    // providers at once. An explicit `provider` field still wins.
    const at = model.indexOf('@');
    const pinnedProvider = at > 0 ? model.slice(at + 1) : '';
    if (at > 0) model = model.slice(0, at);
    const provider = String(parsed.body.provider ?? '') || pinnedProvider || String(selection.provider ?? '');
    if (provider === '') throw Object.assign(new Error('no default gateway provider is configured'), { statusCode: 400 });
    const outcome = { text: '', reasoning: '', toolCalls: [], usage: undefined, truncated: false, error: undefined };
    const id = MESSAGE_PATHS.has(request.pathname)
      ? `msg_${crypto.randomBytes(12).toString('hex')}`
      : RESPONSE_PATHS.has(request.pathname)
        ? `resp_${crypto.randomBytes(8).toString('hex')}`
        : `chatcmpl_${crypto.randomBytes(8).toString('hex')}`;
    const streamOptions = {
      provider,
      model,
      messages: parsed.messages,
      ...(parsed.system ? { system: parsed.system } : {}),
      ...(parsed.tools.length ? { tools: parsed.tools } : {}),
      ...(Number.isFinite(parsed.maxTokens) ? { maxTokens: parsed.maxTokens } : {}),
      ...(Number.isFinite(parsed.temperature) ? { temperature: parsed.temperature } : {}),
      ...(parsed.reasoningEffort ? { reasoningEffort: parsed.reasoningEffort } : {}),
      sessionId: 'dsh-my-features-gateway',
      ...(request.signal ? { signal: request.signal } : {}),
    };
    try {
      for await (const chunk of llm.stream(streamOptions)) {
        fold(outcome, chunk);
        if (typeof request.onChunk === 'function') request.onChunk(chunk);
      }
    } catch (error) {
      outcome.error = error instanceof Error ? error.message : String(error);
      outcome.failure = error;
    }
    const respond = responderFor(request.pathname, outcome, id, model, request);
    if (outcome.error === undefined) {
      await respond(request.res, { ...parsed, ...request });
      return outcome;
    }
    const status = Number.isInteger(errorStatus(outcome.failure)) ? errorStatus(outcome.failure) : 502;
    if (MESSAGE_PATHS.has(request.pathname)) {
      json(request.res, status, { type: 'error', error: { type: status >= 500 ? 'api_error' : 'invalid_request_error', message: outcome.error } });
    } else {
      json(request.res, status, { error: { message: outcome.error, type: status >= 500 ? 'server_error' : 'invalid_request_error', param: null, code: outcome.failure?.code ?? null } });
    }
    return outcome;
  };
}

export function gatewayModelRow(model, provider) {
  return {
    id: String(model?.id ?? ''),
    object: 'model',
    created: Math.floor(Date.now() / 1000),
    owned_by: String(provider ?? 'dsh-my-features'),
    ...(Number.isFinite(model?.context?.contextWindow) ? { context_window: model.context.contextWindow } : {}),
  };
}

function errorStatus(error) {
  return Number.isInteger(error?.statusCode) ? error.statusCode : Number.isInteger(error?.status) ? error.status : undefined;
}

/** A small catalog adapter used by `/v1/models`. */
export async function refreshGatewayModels(ctx, options = {}) {
  const llm = typeof ctx.get === 'function' ? ctx.get('llm') : ctx.llm;
  if (llm === undefined) return [];
  const providers = [];
  try {
    if (typeof llm.listProviders === 'function') {
      for (const item of llm.listProviders()) {
        const id = typeof item === 'string' ? item : item?.id;
        if (typeof id === 'string' && id !== '') providers.push(id);
      }
    }
  } catch { /* older host service */ }
  const selection = options.defaultSelection?.() ?? {};
  const preferred = String(options.provider ?? selection.provider ?? '');
  const ordered = preferred === '' ? providers : [preferred, ...providers.filter(id => id !== preferred)];
  const seen = new Set();
  const entries = [];
  for (const provider of ordered.slice(0, 32)) {
    try {
      const models = await llm.listModels(provider);
      for (const model of Array.isArray(models) ? models : []) {
        const id = String(model?.id ?? '');
        // Dedupe per provider only: the same model id is often exposed by
        // several providers, and every provider keeps its own copy — a global
        // id dedup would hide models from providers enumerated later.
        const key = `${provider}\u0000${id}`;
        if (id === '' || seen.has(key)) continue;
        seen.add(key);
        entries.push({ id, provider, model });
      }
    } catch { /* one unavailable provider must not hide the rest */ }
  }
  // Every model is exposed as `id@provider`: the same model id is often
  // provided by several providers, and the suffix keeps every (provider,
  // model) pair uniquely addressable. The catalog is sorted by provider first,
  // then model id, for a stable and predictable listing.
  const rows = [];
  for (const entry of entries) {
    rows.push({
      id: `${entry.id}@${entry.provider}`,
      object: 'model',
      created: Math.floor(Date.now() / 1000),
      owned_by: entry.provider,
      ...(Number.isFinite(entry.model?.context?.contextWindow) ? { context_window: entry.model.context.contextWindow } : {}),
    });
  }
  rows.sort((a, b) => a.owned_by.localeCompare(b.owned_by) || a.id.localeCompare(b.id));
  return rows;
}

export const GATEWAY_PROTOCOL = Object.freeze({
  chat: [...CHAT_PATHS],
  responses: [...RESPONSE_PATHS],
  messages: [...MESSAGE_PATHS],
  tokenCount: [...TOKEN_COUNT_PATHS],
});
