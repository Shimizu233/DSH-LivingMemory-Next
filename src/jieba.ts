'use strict';
/**
 * 中文分词 + 停用词。
 * 移植自 upstream core/retrieval/bm25_retriever.py + core/utils/stopwords_manager.py 的思路：
 * FTS5 没有中文分词器，所以索引/查询两侧都先过 jieba，把词用空格拼起来再交给 unicode61。
 */

let jieba: any = null;
let jiebaError: any = null;

function getJieba() {
  if (jieba || jiebaError) return jieba;
  try {
    const mod = require('@node-rs/jieba');
    if (typeof mod.Jieba?.withDict === 'function') {
      const { dict } = require('@node-rs/jieba/dict');
      jieba = mod.Jieba.withDict(dict);
    } else {
      jieba = new mod.Jieba();
    }
  } catch (e: any) {
    jiebaError = e;
    jieba = null;
  }
  return jieba;
}

// 精简停用词表（中文虚词 + 英文常见词 + 聊天口水词）。
// upstream 有更大的 static/stopwords，这里先保留高收益部分，可后续从文件扩展。
const STOPWORDS = new Set(
  `的 了 和 是 在 我 有 就 不 人 都 一 一个 上 也 很 到 说 要 去 你 会 着 没有 看 好 自己 这
   那 他 她 它 我们 你们 他们 什么 怎么 为什么 因为 所以 但是 而且 如果 然后 就是 这个 那个
   可以 现在 时候 还是 已经 还是 这样 那样 一下 一些 这些 那些 吧 呢 吗 啊 呀 哦 嗯 哈 啦 嘛
   么 这 那 里 中 对 与 及 或 被 把 让 给 从 向 于 以 之 其 该 各 每 些 更 最 太 挺 蛮 非常
   今天 明天 昨天 东西 事情 觉得 知道 想要 需要 应该 可能 也许 大概
   the a an and or but if then else of to in on at for with from by is are was were be been
   being do does did have has had i you he she it we they me my your his her its our their
   this that these those what which who whom when where why how not no yes ok okay`
    .split(/\s+/)
    .filter(Boolean),
);

function isStopword(t: any) {
  return STOPWORDS.has(t) || STOPWORDS.has(t.toLowerCase());
}

/** 索引侧：分词 + 去停用词 + 去纯标点，返回空格串。 */
function tokenizeForIndex(text: any) {
  if (!text) return '';
  const j = getJieba();
  const raw = j ? j.cut(String(text), true) : String(text).split(/\s+/);
  const out: any = [];
  for (const t0 of raw) {
    const t = String(t0).trim();
    if (!t) continue;
    if (!/[\p{L}\p{N}]/u.test(t)) continue; // 纯标点/空白
    if (t.length === 1 && /[\u4e00-\u9fff]/.test(t) && isStopword(t)) continue;
    if (isStopword(t)) continue;
    out.push(t);
  }
  return out.join(' ');
}

/** 查询侧：返回词数组（供 FTS MATCH 表达式与图像谱种子复用）。 */
function tokenizeQuery(text: any) {
  const s = tokenizeForIndex(text);
  return s ? s.split(' ') : [];
}

const SINGLE_CJK_RE = /^[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]$/u;

/** 是否恰好是一个 CJK 基本/扩展 A/兼容区汉字（按码点计）。 */
function isSingleCjkToken(token: any): boolean {
  return typeof token === 'string' && SINGLE_CJK_RE.test(token);
}

/**
 * 查询 tokens 是否归约为唯一一个 CJK 单字；是则返回该字，否则 null。
 * 只对这种查询启用 FTS 中缀兜底，多字词/英文/停用词清空后的查询不走兜底。
 */
function singleCjkQueryChar(tokens: any): string | null {
  if (!Array.isArray(tokens) || !tokens.length) return null;
  const unique = [...new Set(tokens.filter((t: any) => typeof t === 'string' && t))];
  return unique.length === 1 && isSingleCjkToken(unique[0]) ? unique[0] : null;
}

/** 把词数组转成安全的 FTS5 MATCH 表达式（OR 连接，带前缀通配）。 */
function toFtsQuery(tokens: any, { prefix = true }: any = {}) {
  const esc = tokens
    .filter((t: any) => t && /[\p{L}\p{N}]/u.test(t))
    .map((t: any) => {
      // 中文单字也需要前缀：否则“猫”无法命中被 jieba 当作一个词索引的“猫娘/猫咪”。
      const singleCjk = isSingleCjkToken(t);
      return '"' + t.replace(/"/g, '""') + '"' + (prefix && (t.length > 1 || singleCjk) ? '*' : '');
    });
  if (!esc.length) return null;
  // FTS5 特殊字符已通过引号转义；用 OR 拉召回，排序交给 bm25 与 RRF
  return esc.join(' OR ');
}

module.exports = {
  getJieba, tokenizeForIndex, tokenizeQuery, toFtsQuery,
  isSingleCjkToken, singleCjkQueryChar,
  STOPWORDS, isStopword,
};
