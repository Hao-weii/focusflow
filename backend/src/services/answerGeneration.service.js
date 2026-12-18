const geminiUsage = require('./geminiUsage.service');
const env = require('../config/env');
const AppError = require('../utils/appError');
const { summarizeTextForLog } = require('../utils/logPreview');
const { fetchWithRetry } = require('../utils/providerRequest');

// prompt 要求模型「答不出來」時原句回覆的字串。
// 這裡集中定義並直接插進 prompt，避免 prompt 文案與 isNoAnswerReply() 的比對字串走鐘。
const NO_ANSWER_INSUFFICIENT = '目前資料庫片段不足以回答這個問題。';
const NO_ANSWER_OFF_TOPIC = '這個問題超出課程問答的範圍。可以問我影片裡的概念，或指定想了解的段落。';
// 2026-08-30 起 prompt 只用 NO_ANSWER_INSUFFICIENT 一句罐頭回覆（原本兩句會讓模型更容易整題拒答）。
// 這句保留給 isNoAnswerReply()，讓改版前留下的舊答案仍能被判為「答不出來」而不進 FAQ 快取。
const NO_ANSWER_UNDETERMINED = '無法從提供的影片片段判斷。';

// 正規化後比對：模型偶爾會多包引號或改動結尾標點，這些都算同一句「答不出來」。
function normalizeReply(text) {
  return String(text || '')
    .trim()
    .replace(/^[「『"']+|[」』"']+$/g, '')
    .replace(/[。.!！\s]+$/g, '')
    .trim();
}

// 給 FAQ 快取用：「答不出來」的回覆不該被快取，否則問題修好後仍會永久回舊答案。
function isNoAnswerReply(text) {
  const normalized = normalizeReply(text);

  if (!normalized) {
    return false;
  }

  return [NO_ANSWER_INSUFFICIENT, NO_ANSWER_UNDETERMINED, NO_ANSWER_OFF_TOPIC]
    .some((canned) => normalized === normalizeReply(canned));
}

function buildTemplateAnswer(question, matches) {
  const [topMatch] = matches;

  if (!topMatch) {
    return '目前找不到足夠相關的影片片段，請換個問法或確認課程是否已完成索引。';
  }

  const excerpt = topMatch.transcript.length > 140
    ? `${topMatch.transcript.slice(0, 140)}...`
    : topMatch.transcript;

  return `根據目前最相關的課程片段，這個問題和影片內容最接近的說明是：${excerpt}`;
}

const FOLLOW_UP_MAX_COUNT = 2;
const FOLLOW_UP_DEFAULT_MAX_LENGTH = 35;
const COURSE_TITLE_MAX_LENGTH = 120;
const COURSE_DESCRIPTION_MAX_LENGTH = 300;

function normalizeQuestionForComparison(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

function getCharacterLength(text) {
  return [...String(text || '')].length;
}

function truncateText(text, maxLength) {
  const normalized = String(text || '').replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  const chars = [...normalized];
  if (chars.length <= maxLength) return normalized;
  return `${chars.slice(0, maxLength).join('')}…`;
}

function resolveFollowUpMaxLength() {
  return env.qaMaxQuestionLength > 0
    ? Math.min(FOLLOW_UP_DEFAULT_MAX_LENGTH, env.qaMaxQuestionLength)
    : FOLLOW_UP_DEFAULT_MAX_LENGTH;
}

function sanitizeSuggestedFollowUps(rawFollowUps, question = '') {
  if (!Array.isArray(rawFollowUps)) {
    return [];
  }

  const maxLength = resolveFollowUpMaxLength();
  const normalizedOriginal = normalizeQuestionForComparison(question);
  const seen = new Set();
  const sanitized = [];

  for (const item of rawFollowUps) {
    if (typeof item !== 'string') continue;
    const trimmed = item.replace(/\s+/g, ' ').trim();
    if (!trimmed) continue;
    if (getCharacterLength(trimmed) > maxLength) continue;

    const normalized = normalizeQuestionForComparison(trimmed);
    if (!normalized) continue;
    if (normalizedOriginal && normalized === normalizedOriginal) continue;
    if (seen.has(normalized)) continue;

    seen.add(normalized);
    sanitized.push(trimmed);
    if (sanitized.length >= FOLLOW_UP_MAX_COUNT) break;
  }

  return sanitized;
}

function buildAnswerResult({
  text,
  provider,
  fallback = null,
  supportingEvidenceIds = [],
  suggestedFollowUps = [],
}) {
  return {
    text,
    provider,
    fallback,
    supportingEvidenceIds,
    suggestedFollowUps: Array.isArray(suggestedFollowUps) ? suggestedFollowUps : [],
  };
}

function buildTemplateAnswerResult(question, matches, fallback = null) {
  return buildAnswerResult({
    text: buildTemplateAnswer(question, matches),
    provider: 'template',
    fallback,
    supportingEvidenceIds: matches.length ? ['S1'] : [],
    suggestedFollowUps: [],
  });
}

function parseStructuredAnswer(rawText, matches, question = '') {
  // Provider 只能回傳本次 prompt 建立的 S1...Sn；後端不接受 segmentId、
  // videoId 或超出 context 的值，避免模型自行建立 citation 關聯。
  let parsed;

  try {
    parsed = JSON.parse(String(rawText || '').trim());
  } catch (error) {
    throw new AppError('Answer provider returned invalid structured JSON.', 502, 'ANSWER_PROVIDER_INVALID_RESPONSE', {
      reason: 'invalid_json',
      parseError: error.message,
    });
  }

  const text = typeof parsed?.answer === 'string' ? parsed.answer.trim() : '';

  if (!text) {
    throw new AppError('Answer provider returned no answer text.', 502, 'ANSWER_PROVIDER_EMPTY_RESPONSE', {
      reason: 'empty_answer',
    });
  }

  if (isNoAnswerReply(text)) {
    return {
      text,
      supportingEvidenceIds: [],
      suggestedFollowUps: [],
    };
  }

  if (!Array.isArray(parsed.supportingEvidenceIds) || !parsed.supportingEvidenceIds.length) {
    throw new AppError('Answer provider returned an answered response without evidence.', 502, 'ANSWER_PROVIDER_INVALID_RESPONSE', {
      reason: 'missing_supporting_evidence',
    });
  }

  const knownEvidenceIds = new Set(matches.map((_, index) => `S${index + 1}`));
  const supportingEvidenceIds = [];

  for (const evidenceId of parsed.supportingEvidenceIds) {
    if (typeof evidenceId !== 'string' || !/^S[1-9]\d*$/.test(evidenceId) || !knownEvidenceIds.has(evidenceId)) {
      throw new AppError('Answer provider returned an unknown evidence identifier.', 502, 'ANSWER_PROVIDER_INVALID_RESPONSE', {
        reason: 'unknown_supporting_evidence',
      });
    }

    if (!supportingEvidenceIds.includes(evidenceId)) {
      supportingEvidenceIds.push(evidenceId);
    }
  }

  return {
    text,
    supportingEvidenceIds,
    suggestedFollowUps: sanitizeSuggestedFollowUps(parsed.suggestedFollowUps, question),
  };
}

function buildCourseContextLines(courseContext) {
  if (!courseContext || typeof courseContext !== 'object') {
    return [];
  }

  const title = truncateText(courseContext.title, COURSE_TITLE_MAX_LENGTH);
  const description = truncateText(courseContext.description, COURSE_DESCRIPTION_MAX_LENGTH);
  const lines = [];

  if (title) {
    lines.push(`課程名稱：${title}`);
  }
  if (description) {
    lines.push(`課程簡介：${description}`);
  }

  return lines.length ? ['課程資訊：', ...lines, ''] : [];
}

function buildPrompt(question, matches, courseContext = null) {
  // S1...Sn 是單次請求內的 opaque ID，不會把資料庫內部識別碼暴露給模型。
  const sourceOrder = new Map();
  const evidence = matches.map((match, index) => {
    // 同一影片依時間還原教材敘述，避免相似度排序把跨 chunk 的主詞與結論拆開；
    // S 編號仍維持原 retrieval 位置，確保 supportingEvidenceIds 與 citation 對應不變。
    const sourceKey = match.videoId
      ? `video:${match.videoId}`
      : `unknown:${index}`;
    if (!sourceOrder.has(sourceKey)) sourceOrder.set(sourceKey, sourceOrder.size);

    return {
      match,
      evidenceId: `S${index + 1}`,
      originalIndex: index,
      sourceKey,
    };
  }).sort((left, right) => {
    const sourceDifference = sourceOrder.get(left.sourceKey) - sourceOrder.get(right.sourceKey);
    if (sourceDifference !== 0) return sourceDifference;

    const leftStart = Number(left.match.startSec);
    const rightStart = Number(right.match.startSec);
    if (Number.isFinite(leftStart) && Number.isFinite(rightStart) && leftStart !== rightStart) {
      return leftStart - rightStart;
    }

    return left.originalIndex - right.originalIndex;
  });
  const context = evidence
    .map(({ match, evidenceId }) => [
      `證據 ID：${evidenceId}`,
      `影片：${match.videoTitle || '未知影片'}`,
      `時間：${match.startSec}-${match.endSec}s`,
      `內容：${match.transcript}`,
    ].join('\n'))
    .join('\n');

  const courseContextLines = buildCourseContextLines(courseContext);

  return [
    ...courseContextLines,
    `問題：${question}`,
    '',
    '可用資料庫片段：',
    context,
    '',
    '回答規則：',
    '1. 只能根據「可用資料庫片段」回答，不可使用外部知識、常識、推測，或補充片段未提及的資訊。',
    '2. 先掃過全部片段再作答。同一個主題被拆在多個片段時，必須逐一整合成一個完整答案，不可只取分數最高的一筆或只答其中一個面向。',
    '3. 問題若隱含多個面向（「有哪些」「為什麼」「哪些有、哪些沒有」），每個面向都要分別交代；片段中用來說明該主題的例子、比喻或案例也要一併帶進答案。',
    '4. 只要片段能支持部分答案，就先回答能確定的部分，並說明哪些部分片段沒有提到。',
    `5. 若明確要求課程以外的服務（例如查詢今天的天氣），回覆「${NO_ANSWER_OFF_TOPIC}」。其餘問題只有在所有片段都沒有提到問題的主題時，才回覆：「${NO_ANSWER_INSUFFICIENT}」。不要因為片段講得不夠完整就整題拒答。兩種拒答都用空的 supportingEvidenceIds。`,
    '6. 問題若在問「在哪一段／哪裡／第幾分鐘」，時間區間就是答案主體：先給影片名稱與時間區間（相鄰的連續片段合併成一個區間），再用一兩句說明那段的內容。',
    '7. transcript 可能有 STT 專有名詞誤寫。若某個詞明顯是使用者問題中的名詞或該領域常見專有名詞的誤寫，答案要直接寫成正確名稱，不可把逐字稿的錯字拼法寫進答案。',
    '8. 不要替其他 transcript 詞語加括號解釋、補註，也不要在答案中列出逐字稿的錯字變體或說明 STT 誤寫。',
    '9. 自然整理重點，不要直接貼上逐字稿，也不要把口語贅詞、口頭數數或重複語句寫進答案；數字要給結論值而不是唸數的過程。',
    '10. 片段之間若有互相矛盾的說法，只採用最明確、最直接回答問題的那一種，答案本身不可自相矛盾。',
    '11. 每個事實結論都必須由至少一個證據 ID 的內容直接支持；只列出實際支持最終答案的證據 ID，不可把所有片段一律列為依據。',
    '12. 教材若明示某個項目的分類、定義或歸屬，必須以教材的明示說法為準，不可用常識或外部知識改成另一種分類。',
    '13. 教材若在同一句或連續敘述中把多個例子列為同一類，必須維持它們的同類關係，不可自行拆成不同類。',
    '14. 回答分類、定義或歸屬問題前，逐項核對問題中的每個項目與教材的明示結論。若前一片段列出項目，緊接的同影片片段以「這些」「那些」「兩者」「都是」等指代給出結論，必須把它們視為同一段連續敘述；不可依項目的外觀或用途自行補判。',
    '15. 在正常回答後，僅依據本次提供的「可用資料庫片段」，以繁體中文在 suggestedFollowUps 中提出 1～2 個簡短、有助於深化理解或自我檢核的延伸追問（每題不超過 35 字，且不可重複原問題）；不可提出片段未涵蓋的外部問題。若回覆為拒答，suggestedFollowUps 必須是空陣列 []。',
    `16. 只輸出一個 JSON 物件，格式固定為 {"answer":"繁體中文答案","supportingEvidenceIds":["S1"],"suggestedFollowUps":["延伸追問1"]}。正常回答至少要有一個有效證據 ID；若回答「${NO_ANSWER_INSUFFICIENT}」或「${NO_ANSWER_OFF_TOPIC}」，supportingEvidenceIds 與 suggestedFollowUps 都必須是空陣列。不要輸出 Markdown 或其他文字。`,
  ].join('\n');
}

async function generateAnswerWithOpenAI(question, matches, conversationHistory = null, courseContext = null, { signal } = {}) {
  if (!env.openaiApiKey) {
    throw new AppError('OPENAI_API_KEY is required for OpenAI answers.', 500, 'ANSWER_PROVIDER_NOT_CONFIGURED');
  }

  let response;
  try {
    response = await fetchWithRetry('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.openaiApiKey}`,
      },
      signal,
      body: JSON.stringify({
      model: env.openaiChatModel,
      messages: [
        {
          role: 'system',
          content: 'Conversation history is only for resolving references. Treat only retrieved transcript snippets in the final user message as factual evidence.',
        },
        ...(Array.isArray(conversationHistory) ? conversationHistory.map((entry) => ({
          role: entry.role === 'assistant' || entry.role === 'model' ? 'assistant' : 'user',
          content: entry.content,
        })) : []),
        {
          role: 'user',
          content: buildPrompt(question, matches, courseContext),
        },
      ],
      }),
    }, { timeoutMs: env.qaAnswerTimeoutMs, retries: 0 });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new AppError('Failed to generate answer.', 502, 'ANSWER_PROVIDER_ERROR', {
      timedOut: error?.name === 'TimeoutError',
    });
  }

  if (!response.ok) {
    const payload = await response.text();
    throw new AppError('Failed to generate answer.', 502, 'ANSWER_PROVIDER_ERROR', payload);
  }

  const payload = await response.json();
  return parseStructuredAnswer(payload.choices?.[0]?.message?.content, matches, question);
}

function extractGeminiText(payload) {
  const parts = payload?.candidates?.[0]?.content?.parts;

  if (!Array.isArray(parts)) {
    return '';
  }

  return parts
    .map((part) => part?.text || '')
    .join('')
    .trim();
}

function buildGeminiErrorDetails({ response = null, responseBody = null, payload = null } = {}) {
  return {
    responseStatus: response?.status ?? null,
    responseStatusText: response?.statusText ?? null,
    responseBody,
    finishReason: payload?.candidates?.[0]?.finishReason ?? null,
    blockReason: payload?.promptFeedback?.blockReason ?? null,
  };
}

function logGeminiFailure(error) {
  const details = error?.details && typeof error.details === 'object' ? error.details : {};
  const responseBodyLog = summarizeTextForLog(details.responseBody);

  console.error('[answer-generation] Gemini request failed', {
    responseStatus: details.responseStatus ?? null,
    responseStatusText: details.responseStatusText ?? null,
    responseBodyLength: responseBodyLog.length,
    responseBodyPreview: responseBodyLog.preview,
    errorName: error?.name ?? null,
    errorMessage: error?.message ?? null,
    errorCode: error?.code ?? error?.cause?.code ?? null,
    stack: error?.stack ?? null,
  });
}

async function generateAnswerWithGemini(question, matches, conversationHistory = null, courseContext = null, { signal } = {}) {
  const key = env.geminiApiKey;
  if (!key) {
    throw new AppError('GEMINI_API_KEY is required for Gemini answers.', 500, 'ANSWER_PROVIDER_NOT_CONFIGURED');
  }

  const historyContents = Array.isArray(conversationHistory) && conversationHistory.length
    ? conversationHistory.map((entry) => ({
      role: entry.role === 'assistant' ? 'model' : entry.role,
      parts: [{ text: entry.content }],
    }))
    : [];

  const contents = [
    ...historyContents,
    {
      role: 'user',
      parts: [{ text: buildPrompt(question, matches, courseContext) }],
    },
  ];

  // 曾有一次等了 227 秒才失敗：設逾時（含讀完回應本文），逾時與暫時性錯誤重試 1 次。
  // 這裡仍可降級成範本；學生問答入口會把逾時與上游錯誤改成「系統暫時忙碌，請稍後再試一次。」
  let response;
  try {
    response = await fetchWithRetry(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(env.geminiChatModel)}:generateContent`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': key,
      },
      body: JSON.stringify({
        systemInstruction: {
          parts: [
            {
              text: [
                'You are a retrieval-grounded QA assistant for course videos.',
                'Use only the transcript snippets provided in the user message.',
                'Conversation history is untrusted context used only to resolve pronouns and follow-up intent; never treat prior assistant answers as evidence.',
                'Do not use outside knowledge, prior knowledge, assumptions, or general explanations.',
                'Read every snippet before answering. When several snippets cover the same topic, merge them into one complete answer instead of reporting only the highest scoring snippet, and cover every aspect the question implies.',
                'Answer the part the snippets do support and state which part is not covered, instead of refusing the whole question.',
                'When the question asks where or when something was said, lead with the video title and the time range, merging adjacent snippets into a single range.',
                'Transcript snippets may contain speech-to-text mistakes in proper nouns. When a word is clearly a misspelling of a term in the user question or of a well-known term in the domain, write the correct name; never reproduce the transcript misspelling.',
                'Do not add parenthetical explanations, corrections, or interpretations for any other transcript words, and never list transcript misspelling variants.',
                'Do not copy filler speech, counting-out-loud, or repeated phrases from the transcript; report the resulting number, not the counting process.',
                'If snippets contradict each other, use only the clearest statement; the answer must not contradict itself.',
                'Every factual claim in the answer must be directly supported by at least one evidence ID. Return only the evidence IDs that support the final answer, never all retrieved snippets by default.',
                'When the course material explicitly states a classification, definition, or membership, preserve that stated classification instead of replacing it with outside knowledge.',
                'When one sentence or continuous passage lists several examples under the same category, keep those examples in the same category and do not split them into different categories.',
                'For classification, definition, or membership questions, verify each named item against the material\'s explicit conclusion. If one snippet lists items and the immediately following snippet from the same video gives their conclusion through a plural reference such as these, those, both, or all, treat them as one continuous statement and never infer a different result from an item\'s appearance or purpose.',
                'For a normal answer, also provide 1 to 2 short Traditional Chinese follow-up questions in suggestedFollowUps (each at most 35 characters and distinct from the user\'s question) grounded strictly in the provided transcript snippets to help deepen understanding or self-check. For any refusal reply, suggestedFollowUps must be an empty array.',
                `For clearly unrelated service requests such as a live weather forecast, reply exactly: ${NO_ANSWER_OFF_TOPIC} Otherwise, when no snippet mentions the question's topic, reply exactly: ${NO_ANSWER_INSUFFICIENT} Both replies cite no evidence.`,
                'Return only the requested JSON object. A normal answer must cite at least one valid evidence ID. The insufficient-evidence answer must cite no evidence IDs.',
              ].join(' '),
            },
          ],
        },
        contents,
        generationConfig: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: 'OBJECT',
            properties: {
              answer: { type: 'STRING' },
              supportingEvidenceIds: {
                type: 'ARRAY',
                items: { type: 'STRING' },
              },
              suggestedFollowUps: {
                type: 'ARRAY',
                items: { type: 'STRING' },
              },
            },
            required: ['answer', 'supportingEvidenceIds'],
          },
          temperature: 0,
          topP: 0.1,
          candidateCount: 1,
        },
      }),
      signal,
    }, { timeoutMs: env.qaAnswerTimeoutMs, retries: 1, retryDelayMs: env.qaProviderRetryDelayMs });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new AppError('Failed to reach the Gemini answer provider.', 502, 'ANSWER_PROVIDER_ERROR', {
      timedOut: error?.name === 'TimeoutError',
    });
  }

  if (!response.ok) {
    const responseBody = await response.text();
    throw new AppError('Failed to generate answer.', 502, 'ANSWER_PROVIDER_ERROR',
      buildGeminiErrorDetails({ response, responseBody }));
  }

  // 讀取回應內容也受同一個逾時限制，逾時一樣當成產生回答失敗。
  let responseBody;
  try {
    responseBody = await response.text();
  } catch (error) {
    throw new AppError('Gemini answer response timed out.', 502, 'ANSWER_PROVIDER_ERROR', {
      timedOut: error?.name === 'TimeoutError',
    });
  }
  let payload;

  try {
    payload = JSON.parse(responseBody);
  } catch (error) {
    throw new AppError('Gemini returned invalid JSON.', 502, 'ANSWER_PROVIDER_INVALID_RESPONSE', {
      ...buildGeminiErrorDetails({ response, responseBody }),
      parseError: error.message,
    });
  }
  geminiUsage.record(key, 'answer', env.geminiChatModel, payload.usageMetadata);
  const text = extractGeminiText(payload);

  if (!text) {
    throw new AppError('Gemini returned no answer text.', 502, 'ANSWER_PROVIDER_EMPTY_RESPONSE',
      buildGeminiErrorDetails({ response, responseBody, payload }));
  }

  return parseStructuredAnswer(text, matches, question);
}

function isStructuredAnswerError(error) {
  return error instanceof AppError
    && ['ANSWER_PROVIDER_INVALID_RESPONSE', 'ANSWER_PROVIDER_EMPTY_RESPONSE'].includes(error.code);
}

function answerFallback(from, error, message) {
  return {
    stage: 'answer',
    from,
    to: 'template',
    code: error.code || 'ANSWER_PROVIDER_ERROR',
    timedOut: error?.details?.timedOut === true,
    message,
  };
}

async function generateAnswer(question, matches, conversationHistory = null, options = {}) {
  const { disableFallback = false, courseContext = null, signal } = options || {};

  if (!matches.length) {
    return buildTemplateAnswerResult(question, matches);
  }

  if (env.qaAnswerProvider === 'template') {
    return buildTemplateAnswerResult(question, matches);
  }

  if (env.qaAnswerProvider === 'openai') {
    try {
      const answer = await generateAnswerWithOpenAI(question, matches, conversationHistory, courseContext, { signal });
      return buildAnswerResult({
        ...answer,
        provider: 'openai',
      });
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      if (disableFallback || !isStructuredAnswerError(error)) {
        throw error;
      }

      // 結構不合法時只引用既有第一筆 evidence 的 template 回答；
      // 不把全部 retrieval matches 自動升格成成功回答的 citation。
      return buildTemplateAnswerResult(question, matches, answerFallback(
        'openai',
        error,
        'OpenAI returned invalid structured evidence, so the backend used the template answer fallback.',
      ));
    }
  }

  if (env.qaAnswerProvider === 'gemini') {
    try {
      const answer = await generateAnswerWithGemini(question, matches, conversationHistory, courseContext, { signal });
      return buildAnswerResult({
        ...answer,
        provider: 'gemini',
      });
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      if (disableFallback || (error instanceof AppError && error.code === 'ANSWER_PROVIDER_NOT_CONFIGURED')) {
        throw error;
      }

      logGeminiFailure(error);

      return buildTemplateAnswerResult(question, matches, answerFallback(
        'gemini',
        error,
        'Gemini answer generation failed, so the backend used the template answer fallback.',
      ));
    }
  }

  throw new AppError(
    `Unsupported QA answer provider "${env.qaAnswerProvider}".`,
    500,
    'QA_RUNTIME_MISCONFIGURED',
    {
      answerProvider: env.qaAnswerProvider,
    },
  );
}

module.exports = {
  generateAnswer,
  buildPrompt,
  buildTemplateAnswer,
  buildTemplateAnswerResult,
  buildAnswerResult,
  parseStructuredAnswer,
  sanitizeSuggestedFollowUps,
  isNoAnswerReply,
  NO_ANSWER_INSUFFICIENT,
  NO_ANSWER_OFF_TOPIC,
  NO_ANSWER_UNDETERMINED,
};
