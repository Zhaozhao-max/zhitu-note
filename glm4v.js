/**
 * 调用智谱 GLM-4V API 识别图片文字，返回结构化 JSON
 * API Key 格式: "id.secret"（来自 https://open.bigmodel.cn/）
 */

const https = require('https');
const crypto = require('crypto');

/**
 * 生成智谱 AI 鉴权 Token（HS256 JWT，无需第三方库）
 */
function generateToken(apiKey) {
  const dotIndex = apiKey.lastIndexOf('.');
  if (dotIndex === -1) throw new Error('API Key 格式错误，应为 "id.secret"');

  const id = apiKey.slice(0, dotIndex);
  const secret = apiKey.slice(dotIndex + 1);

  const header = Buffer.from(JSON.stringify({ alg: 'HS256', sign_type: 'SIGN' })).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({
    api_key: id,
    exp: now + 3600,
    timestamp: now,
  })).toString('base64url');

  const signature = crypto
    .createHmac('sha256', secret)
    .update(`${header}.${payload}`)
    .digest('base64url');

  return `${header}.${payload}.${signature}`;
}

/**
 * 解析模型返回内容，从中提取第一个 JSON 对象
 * 处理模型在字符串值内插入真实换行符/制表符等控制字符的情况
 */
function extractJSON(text) {
  const stripped = text.replace(/```(?:json)?\s*/gi, '').replace(/```/g, '').trim();
  const match = stripped.match(/\{[\s\S]*\}/);
  if (!match) throw new Error(`响应中未找到 JSON，原始内容：${text}`);

  let jsonStr = match[0];

  // 直接尝试解析
  try {
    return JSON.parse(jsonStr);
  } catch {
    // 将 JSON 字符串值内的真实控制字符替换为合法转义序列
    // 仅替换引号内部的内容，避免破坏 JSON 结构符号
    jsonStr = jsonStr.replace(/"((?:[^"\\]|\\.)*)"/gs, (_, inner) => {
      const escaped = inner
        .replace(/\\/g, '\\\\')   // 已有反斜杠先转义（防止二次处理）
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\r')
        .replace(/\t/g, '\\t');
      return `"${escaped}"`;
    });
    // 修正二次转义问题（\\\\ → \\）
    jsonStr = jsonStr.replace(/\\\\\\/g, '\\');
    return JSON.parse(jsonStr);
  }
}

/**
 * Dice 系数：基于字符二元组的字符串相似度，范围 [0, 1]
 * 适合中文段落比较，单字符串退化为精确匹配
 */
function stringSimilarity(a, b) {
  if (a === b) return 1;
  if (!a || !b) return 0;
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0;

  const bigrams = (s) => {
    const map = new Map();
    for (let i = 0; i < s.length - 1; i++) {
      const bg = s[i] + s[i + 1];
      map.set(bg, (map.get(bg) || 0) + 1);
    }
    return map;
  };

  const aMap = bigrams(a);
  const bMap = bigrams(b);
  let intersection = 0;
  for (const [bg, count] of aMap) {
    intersection += Math.min(count, bMap.get(bg) || 0);
  }
  return (2 * intersection) / ((a.length - 1) + (b.length - 1));
}

/**
 * 对 OCR 原文去重：按双换行切段，去除完全重复及相似度 >90% 的段落
 * 返回 { text: string, removedCount: number, beforeLen: number, afterLen: number }
 */
function deduplicateText(text) {
  const beforeLen = text.length;
  const paragraphs = text.split(/\n{2,}/);
  const kept = [];

  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (!trimmed) continue;
    const isDuplicate = kept.some((k) => stringSimilarity(k, trimmed) > 0.9);
    if (!isDuplicate) kept.push(trimmed);
  }

  const deduped = kept.join('\n\n');
  return {
    text: deduped,
    removedCount: paragraphs.filter(p => p.trim()).length - kept.length,
    beforeLen,
    afterLen: deduped.length,
  };
}

/**
 * POST 请求（返回 Promise）
 */
function post(token, body) {
  return new Promise((resolve, reject) => {
    const bodyStr = JSON.stringify(body);
    const options = {
      hostname: 'open.bigmodel.cn',
      path: '/api/paas/v4/chat/completions',
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(bodyStr),
      },
    };

    const req = https.request(options, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString();
        try {
          const parsed = JSON.parse(raw);
          if (parsed.error) reject(new Error(`API 错误 ${parsed.error.code}: ${parsed.error.message}`));
          else resolve(parsed);
        } catch {
          reject(new Error(`无法解析响应：${raw}`));
        }
      });
    });

    req.on('error', reject);
    req.write(bodyStr);
    req.end();
  });
}

/**
 * 主函数：接收 base64 图片，返回结构化识别结果
 *
 * @param {string} base64Image  - 图片 base64 字符串（不含 data URI 前缀）
 * @param {string} apiKey       - 智谱 API Key（格式 "id.secret"）
 * @param {string} [mimeType]   - 图片 MIME 类型，默认 image/jpeg
 * @returns {Promise<{
 *   original_text: string,
 *   structured_content: { title: string, sections: { heading: string, points: string[] }[] },
 *   ai_suggestions: { tags: string[], keywords: string[], missing_context: string }
 * }>}
 */
async function analyzeImage(base64Image, apiKey, mimeType = 'image/jpeg') {
  const token = generateToken(apiKey);

  // 两步分离：① 完整OCR不改写  ② AI只做结构整理和元信息补充
  const prompt = `只输出JSON不要其他内容。对图片做两件事：①完整OCR：逐字提取所有文字不改写不省略，换行用\\n保留，模糊/遮挡/裁切处原地写[模糊]；②结构整理：original_text放完整原文；title取图片顶部标题原文，若标题末尾被截断或不完整则在后面加" [标题不完整]"；sections按"一、二、三..."做heading、其下"1、2、3..."做points拆分，无层级则整体一个section；tags/keywords/missing_context为AI推断放ai_suggestions。格式：{"original_text":"原文\\n换行","structured_content":{"title":"标题原文","sections":[{"heading":"一、原文一级","points":["1、原文二级"]}]},"ai_suggestions":{"tags":["标签"],"keywords":["关键词"],"missing_context":"说明或空字符串"}}`;

  const response = await post(token, {
    model: 'glm-4v',
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'image_url',
            image_url: { url: `data:${mimeType};base64,${base64Image}` },
          },
          {
            type: 'text',
            text: prompt,
          },
        ],
      },
    ],
    temperature: 0.1,
    max_tokens: 2048,
  });

  const content = response.choices?.[0]?.message?.content;
  if (!content) throw new Error('模型返回内容为空');

  const result = extractJSON(content);

  const dedup = deduplicateText(result.original_text ?? '');

  return {
    original_text: dedup.text,
    structured_content: {
      title: result.structured_content?.title ?? '',
      sections: Array.isArray(result.structured_content?.sections)
        ? result.structured_content.sections
        : [],
    },
    ai_suggestions: {
      tags: Array.isArray(result.ai_suggestions?.tags) ? result.ai_suggestions.tags : [],
      keywords: Array.isArray(result.ai_suggestions?.keywords) ? result.ai_suggestions.keywords : [],
      missing_context: result.ai_suggestions?.missing_context ?? '',
    },
    _meta: {
      dedup_before_chars: dedup.beforeLen,
      dedup_after_chars: dedup.afterLen,
      dedup_removed_paragraphs: dedup.removedCount,
    },
  };
}

module.exports = { analyzeImage, deduplicateText };
