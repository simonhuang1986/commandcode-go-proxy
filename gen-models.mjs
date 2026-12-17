#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 simonhuang1986
/**
 * Regenerate models.json from Command Code's public client model catalog.
 *
 * Keeps the models that a Go-plan subscription can call (minimumPlan
 * "individual-go") and that the CLI catalog does not hide. Usage:
 *
 *   node gen-models.mjs [output-file]
 *
 * Without an argument the catalog is written to ./models.json next to this
 * script. Restart the proxy afterwards; it reads models.json only at startup.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CATALOG_URL = process.env.COMMANDCODE_CATALOG_URL || 'https://api.commandcode.ai/provider/v1/models?view=client';
const GO_PLAN = 'individual-go';
const FALLBACK_CONTEXT_WINDOW = 262_144;
const FETCH_TIMEOUT_MS = 30_000;

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positiveNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function nonEmptyStrings(value) {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item) => typeof item === 'string' && item.length > 0);
  return items.length > 0 ? items : undefined;
}

function displayName(id, name) {
  return /[-:]free$/i.test(id) && !/free/i.test(name) ? `${name} (free)` : name;
}

const response = await fetch(CATALOG_URL, {
  headers: { accept: 'application/json' },
  signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
});
if (!response.ok) {
  throw new Error(`Command Code catalog answered HTTP ${response.status}`);
}
const payload = await response.json();
if (!isRecord(payload) || !Array.isArray(payload.data)) {
  throw new Error('Command Code catalog returned an unexpected shape');
}

const models = [];
for (const raw of payload.data) {
  if (!isRecord(raw)) continue;
  const id = nonEmptyString(raw.id);
  if (id === undefined || raw.minimumPlan !== GO_PLAN || raw.hidden === true) continue;
  const label = isRecord(raw.display) ? nonEmptyString(raw.display.label) : undefined;
  const efforts = nonEmptyStrings(raw.reasoningEfforts);
  models.push({
    id,
    name: displayName(id, label ?? nonEmptyString(raw.name) ?? id),
    contextWindow: positiveNumber(raw.context_length) ?? FALLBACK_CONTEXT_WINDOW,
    imageInput: nonEmptyStrings(raw.inputModalities)?.includes('image') ?? false,
    ...(efforts === undefined ? {} : { efforts }),
  });
}
models.sort((a, b) => a.id.localeCompare(b.id));

const output = process.argv[2] ? path.resolve(process.argv[2]) : path.join(__dirname, 'models.json');
fs.writeFileSync(output, JSON.stringify(models, null, 2) + '\n', 'utf8');
console.log(`wrote ${models.length} models to ${output}`);
