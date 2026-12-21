'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');

const GEMINI_HOST = 'generativelanguage.googleapis.com';
const REQUIRED_HELPER = 'backend/src/utils/providerRequest.js';
const REQUIRED_FN = 'fetchWithRetry';
const SERVICES_DIR = path.join(__dirname, '../src/services');

const PRE_FIX_VIDEO_SUMMARY = `
async function callGemini(prompt) {
  const response = await fetch(
    \`https://generativelanguage.googleapis.com/v1beta/models/\${encodeURIComponent(env.geminiChatModel)}:generateContent\`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }] }),
    },
  );
  return response;
}
`;

const PRE_FIX_QUIZ = `
async function callGemini(prompt) {
  const response = await fetch(
    \`https://generativelanguage.googleapis.com/v1beta/models/\${encodeURIComponent(env.geminiChatModel)}:generateContent\`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }] }),
    },
  );
  return response;
}
`;

const PRE_FIX_SHORT_SCRIPT = `
async function callGemini(prompt) {
  const response = await fetch(
    \`https://generativelanguage.googleapis.com/v1beta/models/\${encodeURIComponent(env.geminiChatModel)}:generateContent\`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': key,
      },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }] }),
    },
  );
  return response;
}
`;

function listJsFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listJsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      files.push(fullPath);
    }
  }
  return files;
}

function skipQuoted(source, start) {
  const quote = source[start];
  let index = start + 1;
  if (quote !== '`') {
    while (index < source.length) {
      if (source[index] === '\\') {
        index += 2;
        continue;
      }
      if (source[index] === quote) return index + 1;
      index += 1;
    }
    return index;
  }

  while (index < source.length) {
    if (source[index] === '\\') {
      index += 2;
      continue;
    }
    if (source[index] === '`') return index + 1;
    if (source[index] === '$' && source[index + 1] === '{') {
      index += 2;
      let depth = 1;
      while (index < source.length && depth > 0) {
        const current = source[index];
        if (current === '"' || current === "'" || current === '`') {
          index = skipQuoted(source, index);
          continue;
        }
        if (current === '{') depth += 1;
        else if (current === '}') depth -= 1;
        index += 1;
      }
      continue;
    }
    index += 1;
  }
  return index;
}

function skipTrivia(source, start) {
  let index = start;
  while (index < source.length) {
    if (source[index] === '/' && source[index + 1] === '/') {
      index += 2;
      while (index < source.length && source[index] !== '\n') index += 1;
      continue;
    }
    if (source[index] === '/' && source[index + 1] === '*') {
      index += 2;
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) index += 1;
      index = Math.min(source.length, index + 2);
      continue;
    }
    break;
  }
  return index;
}

function extractCall(source, openParenIndex) {
  let index = openParenIndex;
  let depth = 0;
  while (index < source.length) {
    const current = source[index];
    if (current === '"' || current === "'" || current === '`') {
      index = skipQuoted(source, index);
      continue;
    }
    if (current === '/' && (source[index + 1] === '/' || source[index + 1] === '*')) {
      index = skipTrivia(source, index);
      continue;
    }
    if (current === '(') depth += 1;
    if (current === ')') {
      depth -= 1;
      if (depth === 0) return source.slice(openParenIndex, index + 1);
    }
    index += 1;
  }
  return source.slice(openParenIndex);
}

function geminiUrlBindings(source) {
  const names = new Set();
  const pattern = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(['"`])([\s\S]*?)\2/g;
  let match = pattern.exec(source);
  while (match) {
    if (match[3].includes(GEMINI_HOST)) names.add(match[1]);
    match = pattern.exec(source);
  }
  return names;
}

function findGeminiHttpCalls(source) {
  const bindings = geminiUrlBindings(source);
  const calls = [];
  const pattern = /\b(fetchWithRetry|fetchImpl|fetch)\s*\(/g;
  let match = pattern.exec(source);
  while (match) {
    const before = source.slice(Math.max(0, match.index - 8), match.index);
    if (/\.\s*$/.test(before) && match[1] === 'fetch') {
      match = pattern.exec(source);
      continue;
    }
    const openParenIndex = match.index + match[0].length - 1;
    const callText = extractCall(source, openParenIndex);
    const related = callText.includes(GEMINI_HOST)
      || [...bindings].some((name) => callText.includes(name));
    if (related) {
      calls.push({ callee: match[1], callText, index: match.index });
    }
    match = pattern.exec(source);
  }
  return calls;
}

function hasExplicitTimeoutSignal(callText) {
  if (!/\bsignal\s*:/.test(callText)) return false;
  return /AbortSignal\.(?:timeout|any)\s*\(/.test(callText)
    || /\b(?:timeoutMs|probeTimeoutMs)\b/.test(callText)
    || /\.signal\b/.test(callText);
}

function violationMessage(filePath, callee) {
  return `${filePath} calls ${GEMINI_HOST} via raw ${callee}() without timeout protection. Use ${REQUIRED_FN} from ${REQUIRED_HELPER}.`;
}

function inspectGeminiFetchGuard(source, filePath = 'snippet.js') {
  const violations = [];
  for (const call of findGeminiHttpCalls(source)) {
    if (call.callee === REQUIRED_FN) continue;
    if (call.callee === 'fetchImpl' && hasExplicitTimeoutSignal(call.callText)) continue;
    violations.push({
      filePath,
      callee: call.callee,
      message: violationMessage(filePath, call.callee),
    });
  }
  return violations;
}

function scanGeminiServiceFetches(servicesDir = SERVICES_DIR) {
  const violations = [];
  for (const filePath of listJsFiles(servicesDir)) {
    const source = fs.readFileSync(filePath, 'utf8');
    if (!source.includes(GEMINI_HOST)) continue;
    const relativePath = path.relative(path.join(__dirname, '..'), filePath).split(path.sep).join('/');
    violations.push(...inspectGeminiFetchGuard(source, relativePath));
  }
  return violations;
}

function assertNoUnguardedGeminiFetches(violations) {
  if (!violations.length) return;
  assert.fail(violations.map((item) => item.message).join('\n'));
}

describe('Gemini fetch timeout guard', () => {
  it('修正前的 videoSummary.service.js 片段會失敗，並要求改用 fetchWithRetry', () => {
    const violations = inspectGeminiFetchGuard(PRE_FIX_VIDEO_SUMMARY, 'backend/src/services/videoSummary.service.js');
    assert.equal(violations.length, 1);
    assert.match(violations[0].message, /backend\/src\/utils\/providerRequest\.js/);
    assert.match(violations[0].message, /fetchWithRetry/);
  });

  it('修正前的 quiz.service.js 片段會失敗，並要求改用 fetchWithRetry', () => {
    const violations = inspectGeminiFetchGuard(PRE_FIX_QUIZ, 'backend/src/services/quiz.service.js');
    assert.equal(violations.length, 1);
    assert.match(violations[0].message, /backend\/src\/utils\/providerRequest\.js/);
    assert.match(violations[0].message, /fetchWithRetry/);
  });

  it('修正前的 shortScriptGeneration.service.js 片段會失敗，並要求改用 fetchWithRetry', () => {
    const violations = inspectGeminiFetchGuard(
      PRE_FIX_SHORT_SCRIPT,
      'backend/src/services/shortScriptGeneration.service.js',
    );
    assert.equal(violations.length, 1);
    assert.match(violations[0].message, /backend\/src\/utils\/providerRequest\.js/);
    assert.match(violations[0].message, /fetchWithRetry/);
  });

  it('fetchWithRetry 呼叫 Gemini 時通過', () => {
    const source = `
      const { fetchWithRetry } = require('../utils/providerRequest');
      await fetchWithRetry(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini:generateContent',
        { method: 'POST' },
        { timeoutMs: 30000, retries: 0 },
      );
    `;
    assert.deepEqual(inspectGeminiFetchGuard(source), []);
  });

  it('可注入 fetchImpl 且帶 AbortSignal.timeout 時通過', () => {
    const source = `
      const GOOGLE_MODELS_BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';
      await fetchImpl(\`\${GOOGLE_MODELS_BASE}gemini:generateContent\`, {
        method: 'POST',
        signal: AbortSignal.timeout(timeoutMs),
      });
    `;
    assert.deepEqual(inspectGeminiFetchGuard(source), []);
  });

  it('可注入 fetchImpl 但沒有逾時 signal 時失敗', () => {
    const source = `
      await fetchImpl('https://generativelanguage.googleapis.com/v1beta/models/gemini:generateContent', {
        method: 'POST',
      });
    `;
    const violations = inspectGeminiFetchGuard(source, 'backend/src/services/recutDecision.service.js');
    assert.equal(violations.length, 1);
    assert.match(violations[0].message, /backend\/src\/utils\/providerRequest\.js/);
    assert.match(violations[0].message, /fetchWithRetry/);
  });

  it('backend/src/services 內的 Gemini 呼叫都有逾時保護', () => {
    assertNoUnguardedGeminiFetches(scanGeminiServiceFetches());
  });
});

module.exports = {
  inspectGeminiFetchGuard,
  scanGeminiServiceFetches,
  REQUIRED_HELPER,
  REQUIRED_FN,
};
