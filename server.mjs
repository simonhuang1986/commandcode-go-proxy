#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 simonhuang1986
/**
 * Command Code Go -> OpenAI-compatible proxy.
 *
 * Listens on loopback only. Translates OpenAI Chat Completions requests into
 * Command Code's private `/v1/generate` gateway (`COMMANDCODE_API_MODE=legacy`
 * falls back to `/alpha/generate`) and streams the replies back as OpenAI SSE
 * chunks. The model catalog lives in `models.json`, refreshed by `gen-models.mjs`.
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const HOST = process.env.PROXY_HOST || '127.0.0.1';
const PORT = Number(process.env.PROXY_PORT || 18790);
const BASE_URL = (process.env.COMMANDCODE_BASE_URL || 'https://api.commandcode.ai').replace(/\/+$/, '');
// Transport mode: `v1` speaks the official CLI 1.95+ `/v1/generate` API with
// its client identity headers; `legacy` keeps the old `/alpha/generate` path
// for rollback/comparison (Go plans are refused there by the upstream).
const API_MODE = process.env.COMMANDCODE_API_MODE === 'legacy' ? 'legacy' : 'v1';
const LEGACY_CC_VERSION = '1.74.0';
const CLI_VERSION = process.env.COMMANDCODE_CLI_VERSION || process.env.COMMANDCODE_VERSION || '1.96.2';
const CLI_SURFACE = process.env.COMMANDCODE_CLI_SURFACE || 'cli';
const PROJECT_SLUG = process.env.COMMANDCODE_PROJECT_SLUG || path.basename(process.cwd()) || 'commandcode-proxy';
const TASTE_LEARNING = /^(1|true|yes)$/i.test(process.env.COMMANDCODE_TASTE_LEARNING || '');
const SESSION_ID = `sess_${crypto.randomBytes(8).toString('hex')}`;
const GENERATE_PATH = API_MODE === 'legacy' ? '/alpha/generate' : '/v1/generate';
const MAX_BODY_BYTES = 24 * 1024 * 1024;
const DEFAULT_MAX_TOKENS = 64_000;
const GATEWAY_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const NULL_ARGUMENT_HINT = 'Leave this out by passing null unless you need a value other than the default.';
const __dirname = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const LOG_PATH = path.join(__dirname, 'proxy.log');
const MODELS = JSON.parse(fs.readFileSync(path.join(__dirname, 'models.json'), 'utf8'));

function log(...args) {
  const line = `${new Date().toISOString()} ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`;
  try { fs.appendFileSync(LOG_PATH, line + '\n'); } catch { /* logging must never break serving */ }
  console.log(line);
}

const CREDENTIALS_FILE = process.env.COMMANDCODE_CREDENTIALS_FILE || path.join(os.homedir(), '.commandcode-proxy', 'credentials.json');

function resolveApiKey() {
  const fromEnv = (process.env.COMMANDCODE_API_KEY || '').trim();
  if (fromEnv) return fromEnv;
  let text;
  try { text = fs.readFileSync(CREDENTIALS_FILE, 'utf8'); } catch { return ''; }
  try {
    const parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
    const value = parsed?.refs?.COMMANDCODE_API_KEY;
    return typeof value === 'string' ? value.trim() : '';
  } catch {
    return '';
  }
}

function buildUpstreamHeaders(key) {
  if (API_MODE === 'legacy') {
    return {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
      'x-command-code-version': LEGACY_CC_VERSION,
      'x-cli-environment': 'production',
      'x-co-flag': 'false',
      'user-agent': 'commandcode-proxy/0.1',
    };
  }
  return {
    authorization: `Bearer ${key}`,
    'content-type': 'application/json',
    'user-agent': 'cli',
    'x-command-code-version': CLI_VERSION,
    'x-cli-environment': 'production',
    'x-cli-surface': CLI_SURFACE,
    'x-project-slug': PROJECT_SLUG,
    'x-taste-learning': TASTE_LEARNING ? 'true' : 'false',
    'x-session-id': SESSION_ID,
  };
}

function isRecord(value) { return typeof value === 'object' && value !== null && !Array.isArray(value); }

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => isRecord(part) && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('');
}

function allowsNull(schema) {
  if (!isRecord(schema)) return false;
  if (schema.type === 'null') return true;
  if (Array.isArray(schema.type) && schema.type.includes('null')) return true;
  if (schema.const === null) return true;
  if (Array.isArray(schema.enum) && schema.enum.includes(null)) return true;
  return Array.isArray(schema.anyOf) && schema.anyOf.some(allowsNull);
}

function optionalAsNull(property) {
  const description = typeof property.description === 'string' && property.description.length > 0
    ? `${property.description} ${NULL_ARGUMENT_HINT}`
    : NULL_ARGUMENT_HINT;
  return { anyOf: [ { ...property, description }, { type: 'null', description: 'Use null when you do not need this argument.' } ] };
}

function clientSchema(parameters) {
  if (!isRecord(parameters)) return parameters;
  const schema = { ...parameters };
  if (isRecord(parameters.properties)) {
    const required = new Set(Array.isArray(parameters.required) ? parameters.required : []);
    const properties = {};
    for (const [name, property] of Object.entries(parameters.properties)) {
      const declared = clientSchema(property);
      properties[name] = !required.has(name) && isRecord(declared) && !allowsNull(declared) ? optionalAsNull(declared) : declared;
    }
    schema.properties = properties;
  }
  if (parameters.items !== undefined) schema.items = clientSchema(parameters.items);
  if (Array.isArray(parameters.anyOf)) schema.anyOf = parameters.anyOf.map(clientSchema);
  return schema;
}

function dropNullArguments(value, schema) {
  if (Array.isArray(value)) {
    const items = isRecord(schema) ? schema.items : undefined;
    return value.map((entry) => dropNullArguments(entry, items));
  }
  if (!isRecord(value)) return value;
  const properties = isRecord(schema) && isRecord(schema.properties) ? schema.properties : undefined;
  const required = new Set(isRecord(schema) && Array.isArray(schema.required) ? schema.required : []);
  const dropped = {};
  for (const [name, entry] of Object.entries(value)) {
    if (entry === null) {
      const declared = properties?.[name];
      if (declared !== undefined && !required.has(name) && !allowsNull(declared)) continue;
    }
    dropped[name] = dropNullArguments(entry, properties?.[name]);
  }
  return dropped;
}

function safeParseJson(raw) {
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch { return {}; }
}

function imagePartFromUrl(url) {
  if (typeof url !== 'string' || !url.startsWith('data:')) return undefined;
  const match = url.match(/^data:([^;,]+);base64,/i);
  if (!match) return undefined;
  return { type: 'image', image: url, mimeType: match[1] };
}

function buildGatewayBody(body, modelEntry) {
  const messages = [];
  const toolNameById = new Map();
  let system = '';

  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (!isRecord(message)) continue;
    if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        const id = typeof call?.id === 'string' ? call.id : '';
        const name = typeof call?.function?.name === 'string' ? call.function.name : '';
        if (id !== '') toolNameById.set(id, name);
      }
    }
  }

  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (!isRecord(message)) continue;
    switch (message.role) {
      case 'system':
      case 'developer': {
        const text = textOf(message.content);
        if (text) system += (system ? '\n\n' : '') + text;
        break;
      }
      case 'user': {
        if (typeof message.content === 'string') {
          if (message.content) messages.push({ role: 'user', content: message.content });
          break;
        }
        if (!Array.isArray(message.content)) break;
        const parts = [];
        for (const part of message.content) {
          if (!isRecord(part)) continue;
          if (part.type === 'text' && typeof part.text === 'string' && part.text) {
            parts.push({ type: 'text', text: part.text });
          } else if (part.type === 'image_url') {
            const image = imagePartFromUrl(part.image_url?.url);
            if (image) parts.push(image);
          }
        }
        if (parts.length > 0) {
          messages.push(parts.every((part) => part.type === 'text')
            ? { role: 'user', content: parts.map((part) => part.text).join('') }
            : { role: 'user', content: parts });
        }
        break;
      }
      case 'assistant': {
        const parts = [];
        const text = textOf(message.content);
        if (text) parts.push({ type: 'text', text });
        if (typeof message.reasoning_content === 'string' && message.reasoning_content) {
          parts.push({ type: 'reasoning', text: message.reasoning_content });
        }
        for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
          const id = typeof call?.id === 'string' ? call.id : '';
          const name = typeof call?.function?.name === 'string' ? call.function.name : '';
          if (!id || !name) continue;
          parts.push({ type: 'tool-call', toolCallId: id, toolName: name, input: safeParseJson(call.function?.arguments) });
        }
        if (parts.length > 0) messages.push({ role: 'assistant', content: parts });
        break;
      }
      case 'tool': {
        const id = typeof message.tool_call_id === 'string' ? message.tool_call_id : '';
        if (!id) break;
        const text = textOf(message.content);
        messages.push({
          role: 'tool',
          content: [{
            type: 'tool-result',
            toolCallId: id,
            toolName: toolNameById.get(id) || 'unknown',
            output: { type: 'text', value: text || '(no output)' },
          }],
        });
        break;
      }
      default:
        break;
    }
  }

  const tools = (Array.isArray(body.tools) ? body.tools : [])
    .filter((tool) => isRecord(tool) && tool.type === 'function' && isRecord(tool.function))
    .map((tool) => {
      const fn = tool.function;
      const entry = { name: fn.name, input_schema: clientSchema(fn.parameters) };
      if (typeof fn.description === 'string' && fn.description) entry.description = fn.description;
      return entry;
    });

  const params = {
    model: body.model,
    messages,
    tools,
    system,
    max_tokens: body.max_completion_tokens ?? body.max_tokens ?? DEFAULT_MAX_TOKENS,
    stream: true,
  };
  if (typeof body.temperature === 'number') params.temperature = body.temperature;
  const requestedEffort = body.reasoning_effort;
  if (typeof requestedEffort === 'string' && requestedEffort !== 'off' && GATEWAY_EFFORTS.includes(requestedEffort)) {
    const supported = Array.isArray(modelEntry?.efforts) ? modelEntry.efforts : [];
    if (supported.includes(requestedEffort)) params.reasoning_effort = requestedEffort;
  }

  return {
    config: {
      workingDir: process.cwd(),
      date: new Date().toISOString().split('T')[0],
      environment: `${os.platform()}-${os.arch()}`,
      structure: [],
      isGitRepo: false,
      currentBranch: '',
      mainBranch: '',
      gitStatus: '',
      recentCommits: [],
    },
    memory: API_MODE === 'legacy' ? '' : null,
    taste: API_MODE === 'legacy' ? '' : null,
    skills: null,
    permissionMode: 'standard',
    params,
  };
}

function gatewayUsage(raw) {
  const usage = isRecord(raw) ? raw : undefined;
  if (!usage) return undefined;
  const inputDetails = isRecord(usage.inputTokenDetails) ? usage.inputTokenDetails : undefined;
  const outputDetails = isRecord(usage.outputTokenDetails) ? usage.outputTokenDetails : undefined;
  const cacheRead = inputDetails?.cacheReadTokens;
  const totalInput = usage.inputTokens;
  const noCache = inputDetails?.noCacheTokens;
  const promptTokens = noCache ?? (totalInput !== undefined && cacheRead !== undefined ? Math.max(0, totalInput - cacheRead) : totalInput) ?? 0;
  const completionTokens = usage.outputTokens ?? outputDetails?.textTokens ?? 0;
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    ...(cacheRead !== undefined ? { prompt_tokens_details: { cached_tokens: cacheRead } } : {}),
  };
}

async function* parseGatewayStream(stream) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      const event = parseGatewayLine(line);
      if (event) yield event;
    }
  }
  buffer += decoder.decode();
  const event = parseGatewayLine(buffer.trim());
  if (event) yield event;
}

function parseGatewayLine(line) {
  if (!line || line.startsWith(':')) return undefined;
  if (line.startsWith('data:')) line = line.slice(5).trim();
  if (line === '[DONE]') return undefined;
  try {
    const parsed = JSON.parse(line);
    return isRecord(parsed) && typeof parsed.type === 'string' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function mapFinishReason(raw, hasToolCalls) {
  if (hasToolCalls) return 'tool_calls';
  switch (raw) {
    case 'tool_calls':
    case 'tool-calls':
      return 'tool_calls';
    case 'length':
    case 'max_tokens':
    case 'max-output-tokens':
      return 'length';
    case 'content_filter':
      return 'content_filter';
    default:
      return 'stop';
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function openAiError(message, type = 'invalid_request_error', code = null) {
  return { error: { message, type, param: null, code } };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error(`request body exceeds ${MAX_BODY_BYTES} bytes`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (error) { reject(error); }
    });
    req.on('error', reject);
  });
}

function writeSse(res, payload) {
  if (payload === '[DONE]') {
    res.write('data: [DONE]\n\n');
    return;
  }
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

async function handleChat(req, res, body) {
  const key = resolveApiKey();
  if (!key) {
    sendJson(res, 401, openAiError('COMMANDCODE_API_KEY is not configured for the proxy', 'authentication_error', 'missing_api_key'));
    return;
  }
  const modelEntry = MODELS.find((entry) => entry.id === body.model);
  if (!modelEntry) {
    sendJson(res, 400, openAiError(`unknown model: ${body.model}`, 'invalid_request_error', 'model_not_found'));
    return;
  }

  const toolSchemas = new Map(
    (Array.isArray(body.tools) ? body.tools : [])
      .filter((tool) => isRecord(tool) && tool.type === 'function' && isRecord(tool.function))
      .map((tool) => [tool.function.name, tool.function.parameters]),
  );
  const toolArguments = (raw, name) => {
    const parsed = typeof raw === 'string' ? safeParseJson(raw) : raw;
    const schema = toolSchemas.get(name);
    return schema === undefined ? parsed : dropNullArguments(parsed, schema);
  };

  let upstream;
  try {
    upstream = await fetch(`${BASE_URL}${GENERATE_PATH}`, {
      method: 'POST',
      headers: buildUpstreamHeaders(key),
      body: JSON.stringify(buildGatewayBody(body, modelEntry)),
      signal: AbortSignal.timeout(300_000),
    });
  } catch (error) {
    log('upstream transport error', body.model, error?.message || String(error));
    sendJson(res, 502, openAiError(`Command Code transport error: ${error?.message || error}`, 'api_error', 'transport_error'));
    return;
  }

  if (!upstream.ok) {
    const raw = await upstream.text().catch(() => '');
    let detail = raw;
    try {
      const parsed = JSON.parse(raw);
      detail = parsed?.error?.message || parsed?.message || raw;
    } catch { /* keep raw */ }
    log('upstream http error', upstream.status, body.model, String(detail).slice(0, 300));
    sendJson(res, upstream.status === 401 ? 401 : upstream.status === 403 ? 403 : 502,
      openAiError(String(detail || `Command Code HTTP ${upstream.status}`), 'api_error', `upstream_${upstream.status}`));
    return;
  }
  if (!upstream.body) {
    sendJson(res, 502, openAiError('Command Code returned no response body', 'api_error', 'empty_response'));
    return;
  }

  const id = `chatcmpl-${crypto.randomUUID().replace(/-/g, '')}`;
  const created = Math.floor(Date.now() / 1000);
  const model = body.model;
  const includeUsage = body.stream_options?.include_usage === true;

  if (body.stream === false) {
    let content = '';
    let reasoning = '';
    let finish = 'stop';
    let usage;
    const toolCalls = [];
    let sawTool = false;
    try {
      for await (const event of parseGatewayStream(upstream.body)) {
        if (event.type === 'error') throw new Error(event.message || event.error?.message || 'gateway stream error');
        if (event.type === 'text-delta' && typeof event.text === 'string') content += event.text;
        else if (event.type === 'reasoning-delta' && typeof event.text === 'string') reasoning += event.text;
        else if (event.type === 'tool-call') {
          const callId = event.toolCallId || event.id || `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
          const name = event.toolName || event.name || '';
          const input = toolArguments(event.input ?? event.args ?? event.arguments ?? {}, name);
          toolCalls.push({ id: callId, type: 'function', function: { name, arguments: JSON.stringify(input ?? {}) } });
          sawTool = true;
        } else if (event.type === 'finish-step' || event.type === 'finish') {
          usage = usage || gatewayUsage(event.usage ?? event.totalUsage);
          if (event.type === 'finish') {
            finish = mapFinishReason(event.finishReason ?? event.rawFinishReason, sawTool);
            break;
          }
        }
      }
    } catch (error) {
      sendJson(res, 502, openAiError(`Command Code stream error: ${error?.message || error}`, 'api_error', 'stream_error'));
      return;
    }
    const message = { role: 'assistant', content: content || null };
    if (reasoning) message.reasoning_content = reasoning;
    if (toolCalls.length > 0) message.tool_calls = toolCalls;
    sendJson(res, 200, {
      id, object: 'chat.completion', created, model,
      choices: [{ index: 0, message, finish_reason: finish }],
      ...(usage ? { usage } : {}),
    });
    return;
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  const base = { id, object: 'chat.completion.chunk', created, model };
  writeSse(res, { ...base, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] });
  let finish = 'stop';
  let usage;
  let sawTool = false;
  let toolIndex = 0;
  try {
    for await (const event of parseGatewayStream(upstream.body)) {
      if (event.type === 'error') throw new Error(event.message || event.error?.message || 'gateway stream error');
      if (event.type === 'text-delta' && typeof event.text === 'string' && event.text) {
        writeSse(res, { ...base, choices: [{ index: 0, delta: { content: event.text }, finish_reason: null }] });
      } else if (event.type === 'reasoning-delta' && typeof event.text === 'string' && event.text) {
        writeSse(res, { ...base, choices: [{ index: 0, delta: { reasoning_content: event.text }, finish_reason: null }] });
      } else if (event.type === 'tool-call') {
        const callId = event.toolCallId || event.id || `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
        const name = event.toolName || event.name || '';
        const input = toolArguments(event.input ?? event.args ?? event.arguments ?? {}, name);
        const args = JSON.stringify(input ?? {});
        writeSse(res, { ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: toolIndex, id: callId, type: 'function', function: { name, arguments: args } }] }, finish_reason: null }] });
        toolIndex += 1;
        sawTool = true;
      } else if (event.type === 'finish-step' || event.type === 'finish') {
        usage = usage || gatewayUsage(event.usage ?? event.totalUsage);
        if (event.type === 'finish') {
          finish = mapFinishReason(event.finishReason ?? event.rawFinishReason, sawTool);
          break;
        }
      }
    }
  } catch (error) {
    log('stream error', body.model, error?.message || String(error));
    writeSse(res, openAiError(`Command Code stream error: ${error?.message || error}`, 'api_error', 'stream_error'));
    writeSse(res, '[DONE]');
    res.end();
    return;
  }
  writeSse(res, { ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] });
  if (includeUsage && usage) writeSse(res, { ...base, choices: [], usage });
  writeSse(res, '[DONE]');
  res.end();
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  const url = new URL(req.url || '/', `http://${req.headers.host || `${HOST}:${PORT}`}`);
  try {
    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/v1/health')) {
      const key = resolveApiKey();
      sendJson(res, 200, {
        ok: true, models: MODELS.length, keyConfigured: Boolean(key), upstream: BASE_URL,
        version: API_MODE === 'legacy' ? LEGACY_CC_VERSION : CLI_VERSION,
        apiMode: API_MODE, endpoint: GENERATE_PATH,
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      sendJson(res, 200, {
        object: 'list',
        data: MODELS.map((entry) => ({
          id: entry.id,
          object: 'model',
          created: 0,
          owned_by: 'command-code',
          name: entry.name,
          context_length: entry.contextWindow,
        })),
      });
      return;
    }
    if (req.method === 'POST' && (url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions')) {
      let body;
      try { body = await readBody(req); } catch (error) {
        sendJson(res, 400, openAiError(`invalid JSON body: ${error?.message || error}`));
        return;
      }
      if (!isRecord(body) || typeof body.model !== 'string') {
        sendJson(res, 400, openAiError('body.model is required'));
        return;
      }
      await handleChat(req, res, body);
      log('chat', body.model, res.statusCode, `${Date.now() - started}ms`);
      return;
    }
    sendJson(res, 404, openAiError('not found', 'invalid_request_error', 'not_found'));
  } catch (error) {
    log('unhandled error', error?.stack || String(error));
    if (!res.headersSent) sendJson(res, 500, openAiError(`proxy error: ${error?.message || error}`, 'api_error', 'proxy_error'));
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  log(`listening on http://${HOST}:${PORT} models=${MODELS.length} upstream=${BASE_URL} apiMode=${API_MODE} endpoint=${GENERATE_PATH} cliVersion=${API_MODE === 'legacy' ? LEGACY_CC_VERSION : CLI_VERSION}`);
});
