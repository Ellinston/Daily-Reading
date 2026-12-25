#!/usr/bin/env node

import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectDirectory = scriptDirectory;
const defaultSource = path.join(projectDirectory, "articles.js");
const defaultVault = path.join(projectDirectory, "demo-vault");

const GENERATED_START = "<!-- daily-reader:generated:start -->";
const GENERATED_END = "<!-- daily-reader:generated:end -->";
const USER_START = "<!-- daily-reader:user:start -->";
const USER_END = "<!-- daily-reader:user:end -->";

function parseArgs(argv) {
  const options = { date: localDate(new Date()), source: defaultSource, vault: defaultVault, dryRun: false, backup: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--backup") options.backup = true;
    else if (arg === "--date") options.date = argv[++index] || "";
    else if (arg.startsWith("--date=")) options.date = arg.slice("--date=".length);
    else if (arg === "--source") options.source = argv[++index] || "";
    else if (arg.startsWith("--source=")) options.source = arg.slice("--source=".length);
    else if (arg === "--vault") options.vault = argv[++index] || "";
    else if (arg.startsWith("--vault=")) options.vault = arg.slice("--vault=".length);
    else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else {
      throw new Error("未知参数：" + arg);
    }
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(options.date)) throw new Error("日期必须是 YYYY-MM-DD：" + options.date);
  return options;
}

function printHelp() {
  console.log("用法：node scripts/sync-obsidian.mjs [选项]\n\n" +
    "选项：\n" +
    "  --date YYYY-MM-DD  指定要同步的日期，默认使用今天\n" +
    "  --vault PATH       Obsidian vault，默认：" + defaultVault + "\n" +
    "  --source PATH      示例 articles.js，默认：" + defaultSource + "\n" +
    "  --dry-run          只检查并显示变更，不写入文件\n" +
    "  --backup           修改已有文件前写入带时间戳的 .bak 备份\n" +
    "  --help             显示帮助\n\n" +
    "脚本只替换 daily-reader:generated 区域；没有生成区标记的已有文件会被拒绝修改。");
}

function localDate(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return year + "-" + month + "-" + day;
}

function normalizeArticleDate(value) {
  return String(value).replace(/\s*·\s*/g, "-").replace(/\s+/g, "").trim();
}

function findArrayExpression(source, declaration) {
  const declarationStart = source.indexOf(declaration);
  if (declarationStart < 0) throw new Error("在示例中找不到 " + declaration);
  const start = source.indexOf("[", declarationStart + declaration.length);
  if (start < 0) throw new Error("找不到文章数组的开始位置");

  let depth = 0;
  let quote = "";
  let escaped = false;
  for (let index = start; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = "";
      continue;
    }
    if (char === "'" || char === "\"" || char === String.fromCharCode(96)) {
      quote = char;
      continue;
    }
    if (char === "[") depth += 1;
    if (char === "]") {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error("文章数组没有正常闭合");
}

async function loadArticles(sourcePath) {
  const source = await fs.readFile(sourcePath, "utf8");
  const expression = findArrayExpression(source, "const articles =");
  let articles;
  try {
    articles = vm.runInNewContext("(" + expression + ")", Object.create(null), { timeout: 1000 });
  } catch (error) {
    throw new Error("无法解析示例文章数据：" + error.message);
  }
  if (!Array.isArray(articles) || !articles.length) throw new Error("示例没有可同步的文章");
  for (const article of articles) {
    for (const field of ["id", "date", "title", "volume", "sourcePages", "pdfPage", "intro", "body", "notePrompt"]) {
      if (article[field] === undefined || article[field] === null) throw new Error("文章 " + (article.id || "未知") + " 缺少字段 " + field);
    }
  }
  return articles;
}

function decodeEntities(value) {
  return String(value)
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;/gi, "'");
}

function plainText(value) {
  return decodeEntities(String(value).replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
}

function htmlToMarkdown(html) {
  let markdown = String(html).replace(/<br\s*\/?>/gi, "\n");
  markdown = markdown.replace(/<blockquote>([\s\S]*?)<\/blockquote>/gi, (_, content) => {
    const cite = content.match(/<cite>([\s\S]*?)<\/cite>/i);
    const body = plainText(cite ? content.replace(cite[0], "") : content);
    return "\n> " + body + (cite ? "\n> \n> — " + plainText(cite[1]) : "") + "\n";
  });
  markdown = markdown.replace(/<div\s+class=["']reading-question["']>[\s\S]*?<\/div>/gi, "\n");
  markdown = markdown.replace(/<h2>([\s\S]*?)<\/h2>/gi, (_, content) => "\n## " + plainText(content) + "\n");
  markdown = markdown.replace(/<p\s+class=["']ai-note["']>[\s\S]*?<\/p>/gi, "\n");
  markdown = markdown.replace(/<p>([\s\S]*?)<\/p>/gi, (_, content) => "\n" + plainText(content) + "\n");
  markdown = markdown.replace(/<[^>]+>/g, "");
  markdown = decodeEntities(markdown)
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return markdown;
}

function quoteYaml(value) {
  return JSON.stringify(String(value));
}

function sourceHash(article, bodyMarkdown) {
  return crypto.createHash("sha256").update(JSON.stringify({ article, bodyMarkdown })).digest("hex").slice(0, 16);
}

function normalizeQuoteText(value) {
  return String(value).replace(/==/g, "").replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
}

function extractMarkedQuotes(markdown) {
  const generatedStart = markdown.indexOf(GENERATED_START);
  const generatedEnd = markdown.indexOf(GENERATED_END);
  const generated = generatedStart >= 0 && generatedEnd > generatedStart
    ? markdown.slice(generatedStart + GENERATED_START.length, generatedEnd)
    : markdown;
  const bodyMarker = generated.match(/^## 正文\s*$/m);
  const body = bodyMarker ? generated.slice(bodyMarker.index + bodyMarker[0].length) : generated;
  const quotes = [...body.matchAll(/==([\s\S]*?)==/g)]
    .map((match) => normalizeQuoteText(match[1]))
    .filter(Boolean);
  const userStart = markdown.indexOf(USER_START);
  const userEnd = markdown.indexOf(USER_END);
  if (userStart >= 0 && userEnd > userStart) {
    const userContent = markdown.slice(userStart + USER_START.length, userEnd);
    quotes.push(...[...userContent.matchAll(/\*\*([^*\n]+)\*\*/g)]
      .map((match) => normalizeQuoteText(match[1]))
      .filter(Boolean));
  }
  return quotes;
}

function applyMarkedQuotes(bodyMarkdown, quotes) {
  let result = bodyMarkdown;
  let searchFrom = 0;
  for (const quote of quotes) {
    const index = result.indexOf(quote, searchFrom);
    if (index < 0) continue;
    result = result.slice(0, index) + "==" + quote + "==" + result.slice(index + quote.length);
    searchFrom = index + quote.length + 4;
  }
  return result;
}

function generatedMarkdown(article, date, markedQuotes = []) {
  const bodyMarkdown = applyMarkedQuotes(htmlToMarkdown(article.body), markedQuotes);
  const hash = sourceHash(article, bodyMarkdown);
  const quoteSection = markedQuotes.length
    ? "## 今日金句\n\n" + markedQuotes.map((quote) => "**" + quote + "**").join("\n\n") + "\n\n"
    : "";
  return "---\n" +
    "type: daily-reader-daily\n" +
    "sync_schema: 2\n" +
    "date: " + date + "\n" +
    "article_id: " + quoteYaml(article.id) + "\n" +
    "title: " + quoteYaml(article.title) + "\n" +
    "volume: " + quoteYaml(article.volume) + "\n" +
    "source_pages: " + quoteYaml(article.sourcePages) + "\n" +
    "pdf_page: " + article.pdfPage + "\n" +
    "generated_hash: " + quoteYaml(hash) + "\n" +
    "---\n\n" +
    "# " + article.title + "\n\n" +
    "> [!info] 来源\n" +
    "> " + article.volume + " · 纸面页码 " + article.sourcePages + " · PDF 第 " + article.pdfPage + " 页起\n" +
    "> \n" +
    "> 划线和金句请从正文中选择后保存。\n\n" +
    quoteSection +
    "## 正文\n\n" +
    bodyMarkdown + "\n\n" +
    "";
}

function userSection() {
  return USER_START + "\n" +
    "## 我的笔记\n\n" +
    "<!-- 在这里写今天的阅读笔记。同步脚本不会修改本区。 -->\n\n" +
    "## 我的划线与金句\n\n" +
    "<!-- 从原文中复制或使用 Obsidian 的高亮语法记录；同步脚本不会修改本区。 -->\n" +
    USER_END;
}

function initialNote(article, date) {
  return GENERATED_START + "\n" + generatedMarkdown(article, date) + "\n" + GENERATED_END + "\n\n" + userSection() + "\n";
}

function replaceGeneratedRegion(existing, generated) {
  const start = existing.indexOf(GENERATED_START);
  const end = existing.indexOf(GENERATED_END);
  if (start < 0 && end < 0) throw new Error("已有文件没有生成区标记，为保护用户内容而拒绝修改");
  if (start < 0 || end < start) throw new Error("已有文件的生成区标记不完整，为保护用户内容而拒绝修改");
  if (existing.indexOf(GENERATED_START, start + GENERATED_START.length) >= 0 || existing.indexOf(GENERATED_END, end + GENERATED_END.length) >= 0) {
    throw new Error("已有文件包含重复生成区标记，为保护用户内容而拒绝修改");
  }
  const generatedRegion = existing.slice(start + GENERATED_START.length, end).trim();
  const legacyLayout = !generatedRegion &&
    existing.slice(0, start).includes("generated_hash:") &&
    existing.indexOf(USER_START) > end;
  const replacement = GENERATED_START + "\n" + generated + "\n" + GENERATED_END;
  let result = legacyLayout
    ? replacement + existing.slice(end + GENERATED_END.length)
    : existing.slice(0, start) + replacement + existing.slice(end + GENERATED_END.length);
  const userStart = result.indexOf(USER_START);
  const userEnd = result.indexOf(USER_END);
  if (userStart < 0 && userEnd < 0) result = result.trimEnd() + "\n\n" + userSection() + "\n";
  else if (userStart < 0 || userEnd < userStart) throw new Error("已有文件的用户区标记不完整，为保护用户内容而拒绝修改");
  return result;
}

function safeFileName(value) {
  return String(value).replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-").replace(/[. ]+$/g, "").trim();
}

async function readOrCreate(target, article, date) {
  try {
    const existing = await fs.readFile(target, "utf8");
    return { content: replaceGeneratedRegion(existing, generatedMarkdown(article, date, extractMarkedQuotes(existing))), existed: true };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return { content: initialNote(article, date), existed: false };
  }
}

async function backupFile(target) {
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
  const backup = target + "." + stamp + ".bak";
  await fs.copyFile(target, backup);
  return backup;
}

async function writeIfChanged(target, next, options) {
  let current = null;
  try {
    current = await fs.readFile(target, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (current === next.content) return { status: "unchanged", backup: null };
  if (options.dryRun) return { status: current === null ? "create" : "update", backup: null };
  let backup = null;
  if (options.backup && current !== null) backup = await backupFile(target);
  await fs.writeFile(target, next.content, "utf8");
  return { status: current === null ? "created" : "updated", backup };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const sourcePath = path.resolve(options.source);
  const vaultPath = path.resolve(options.vault);
  const articles = await loadArticles(sourcePath);
  const article = articles.find((item) => normalizeArticleDate(item.date) === options.date);
  if (!article) throw new Error(options.date + " 没有对应的每日文章；为避免同步错误内容，脚本不会回退到其他日期。");

  const archiveDirectory = path.join(vaultPath, "Daily");
  const targets = [
    { label: "今日入口", path: path.join(vaultPath, "Areas", "每日阅读", "今日读物.md") },
    { label: "历史归档", path: path.join(archiveDirectory, options.date + "-" + safeFileName(article.title) + ".md") },
  ];
  if (!options.dryRun) await Promise.all(targets.map(t => fs.mkdir(path.dirname(t.path), { recursive: true })));
  console.log("同步日期：" + options.date);
  console.log("文章：" + article.title + "（" + article.id + "）");
  console.log("来源：" + sourcePath);
  console.log("目标：" + vaultPath);
  for (const target of targets) {
    const next = await readOrCreate(target.path, article, options.date);
    const result = await writeIfChanged(target.path, next, options);
    console.log(result.status.padEnd(9) + " " + target.label + "：" + target.path + (result.backup ? "（备份：" + result.backup + "）" : ""));
  }
  if (options.dryRun) console.log("dry-run：没有写入任何文件。");
}

main().catch((error) => {
  console.error("同步失败：" + error.message);
  process.exitCode = 1;
});
