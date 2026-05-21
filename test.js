/**
 * 测试脚本：两种用法
 *   1. node test.js                    → 用内置示例图片（纯文字，无需外部文件）
 *   2. node test.js path/to/image.jpg  → 识别本地图片
 */

const fs = require('fs');
const path = require('path');
const { analyzeImage } = require('./glm4v');

// 自动加载 .env 文件（无需安装 dotenv）
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  fs.readFileSync(envPath, 'utf8')
    .split('\n')
    .forEach((line) => {
      const [key, ...vals] = line.trim().split('=');
      if (key && vals.length && !process.env[key]) {
        process.env[key] = vals.join('=');
      }
    });
}

const API_KEY = process.env.ZHIPU_API_KEY;

if (!API_KEY) {
  console.error('❌  未找到 ZHIPU_API_KEY，请在 .env 文件中配置：');
  console.error('   ZHIPU_API_KEY=your_id.your_secret');
  process.exit(1);
}

/**
 * 生成一张简单的内嵌测试图片（1×1 白色像素 PNG）
 * 仅用于验证 API 连通性；实际使用时换成真实图片。
 */
const DEMO_BASE64_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

async function main() {
  let base64;
  let mimeType = 'image/jpeg';
  let source;

  const imagePath = process.argv[2];

  if (imagePath) {
    // 从本地文件读取
    const abs = path.resolve(imagePath);
    if (!fs.existsSync(abs)) {
      console.error(`❌  文件不存在：${abs}`);
      process.exit(1);
    }
    base64 = fs.readFileSync(abs).toString('base64');
    mimeType = abs.endsWith('.png') ? 'image/png'
             : abs.endsWith('.webp') ? 'image/webp'
             : 'image/jpeg';
    source = abs;
  } else {
    // 使用内置演示图片
    base64 = DEMO_BASE64_PNG;
    mimeType = 'image/png';
    source = '内置演示图片（1×1 白色像素，仅验证连通性）';
  }

  console.log(`\n📷  图片来源：${source}`);
  console.log('⏳  正在调用 GLM-4V API ...\n');

  const startMs = Date.now();
  try {
    const result = await analyzeImage(base64, API_KEY, mimeType);
    const elapsed = ((Date.now() - startMs) / 1000).toFixed(2);

    console.log('✅  识别成功（耗时', elapsed, '秒）\n');

    // ── 完整 JSON ──
    console.log('── 完整结果 (JSON) ───────────────────────');
    console.log(JSON.stringify(result, null, 2));
    console.log('──────────────────────────────────────────\n');

    // ── 原文 OCR ──
    console.log('📄  [原文 OCR]');
    console.log(result.original_text || '（空）');

    // ── 结构化内容 ──
    console.log('\n📐  [结构化内容]（来自原文）');
    if (result.structured_content.title) {
      console.log(`  标题：${result.structured_content.title}`);
    }
    result.structured_content.sections.forEach((sec, i) => {
      console.log(`  ${i + 1}. ${sec.heading || '（无标题段落）'}`);
      (sec.points || []).forEach((p) => console.log(`     • ${p}`));
    });

    // ── AI 建议 ──
    console.log('\n🤖  [AI 建议]（AI 生成，非原文）');
    console.log('  标签：', result.ai_suggestions.tags.join(' / ') || '（无）');
    console.log('  关键词：', result.ai_suggestions.keywords.join('、') || '（无）');
    if (result.ai_suggestions.missing_context) {
      console.log('  补充上下文：', result.ai_suggestions.missing_context);
    }

    // ── 去重统计 ──
    if (result._meta) {
      const { dedup_before_chars, dedup_after_chars, dedup_removed_paragraphs } = result._meta;
      const saved = dedup_before_chars - dedup_after_chars;
      const ratio = dedup_before_chars > 0
        ? ((saved / dedup_before_chars) * 100).toFixed(1)
        : '0.0';
      console.log('\n📊  [去重统计]');
      console.log(`  去重前：${dedup_before_chars} 字符`);
      console.log(`  去重后：${dedup_after_chars} 字符`);
      console.log(`  移除段落：${dedup_removed_paragraphs} 段  |  节省：${saved} 字符（${ratio}%）`);
    }
  } catch (err) {
    console.error('❌  调用失败：', err.message);
    process.exit(1);
  }
}

main();
