/* 允许重复注入：已经加载过就整体跳过，
   否则顶层的 const / function 会与上一次的声明冲突，
   整个注入批次都会失败。 */
if (window.__htmlAnnoAnchor) {
  /* 复用现有实例 */
} else {
/**
 * 批注锚点：把「一段文字」稳定地定位到文档里，不依赖任何 XPath 或数字偏移。
 *
 * 做法是给页面里每个文本节点按文档顺序编号，批注记下
 * {块序号, 段内字符偏移, 引用原文, 前后文}。还原时先按编号精确命中；
 * 编号对不上（文件被别处编辑过）就退化成「在全文里搜原文 + 上下文」。
 *
 * 为什么不存 XPath：HTML 被别的工具格式化或用编辑器改一行，XPath 就全废了。
 * 为什么不存绝对字符偏移：插一张图、删一段话，后面所有批注全部错位。
 */

const CONTEXT_LEN = 32;
const MAX_CANDIDATES = 4000;

/** 参与定位的元素：块级、可插入高亮且有实际文字。 */
const SKIP_TAGS = new Set([
  "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "IFRAME", "OBJECT", "EMBED",
  "SVG", "CANVAS", "VIDEO", "AUDIO", "HEAD", "META", "LINK", "TITLE",
]);

/**
 * 插件自己的 UI（侧栏、工具条）不参与锚点。
 *
 * 注意：高亮包裹 span（.html-anno-hl）里的文字**要参与**——它只是正文被切了一段，
 * 如果排除掉，带高亮的页面和干净页面的节点序号会不一致，
 * 用户重新打开后继续加批注时序号就错位了。
 */
function isOwnNode(node) {
  const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
  if (!el) return false;
  return Boolean(el.closest("#html-anno-root, #html-anno-tooltip, #html-anno__payload"));
}

/**
 * 收集当前文档中所有可批注的文本节点，按文档顺序。
 * @returns {Array<{node: Text, text: string}>}
 */
function collectTextNodes() {
  const result = [];
  if (!document.body) return result;

  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const text = node.nodeValue || "";
      if (!text.trim()) return NodeFilter.FILTER_REJECT;
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (SKIP_TAGS.has(parent.tagName)) return NodeFilter.FILTER_REJECT;
      if (parent.closest("#html-anno-root, #html-anno-tooltip, #html-anno__payload")) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  let node = walker.nextNode();
  while (node) {
    result.push({ node, text: node.nodeValue || "" });
    if (result.length > MAX_CANDIDATES) break;
    node = walker.nextNode();
  }
  return result;
}

/**
 * 由当前选区生成锚点。
 * @param {Selection} selection
 * @returns {object|null} 锚点；选区跨出可批注范围时返回 null
 */
/**
 * 计算选区在全文中的字符偏移。
 *
 * 把「第几个文本节点 + 节点内偏移」换算成「全文第几个字」，
 * 后面节点顺序变了（比如插入了新段落）时，这个绝对值仍然能当搜索起点用。
 */
function textPositionOf(textNodes, startIdx, startOffset, length) {
  if (!textNodes || !textNodes.length) return null;
  let start = 0;
  for (let i = 0; i < startIdx && i < textNodes.length; i++) {
    start += (textNodes[i].text || "").length;
  }
  start += startOffset;
  return { start, end: start + length };
}

function buildAnchorFromSelection(selection) {
  if (!selection || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (range.collapsed) return null;

  const textNodes = collectTextNodes();
  const indexOf = new Map();
  textNodes.forEach((entry, idx) => indexOf.set(entry.node, idx));

  // 选中区域的起点和终点必须都落在可批注的文本节点里
  let startNode = range.startContainer;
  let startOffset = range.startOffset;
  if (startNode.nodeType !== Node.TEXT_NODE) {
    const inner = firstTextIn(range.startContainer);
    if (!inner) return null;
    startNode = inner;
    startOffset = 0;
  }

  const startIdx = indexOf.get(startNode);
  if (startIdx === undefined) return null;

  // 用 Range 精确截取选中文字，避免自己算跨节点偏移出错
  const quote = String(range.toString() || "").replace(/\s+/g, " ").trim();
  if (!quote) return null;

  // 记录原始长度：跨节点累加时按它算边界，不能被 trim 后的长度误导
  const rawLength = String(range.toString() || "").replace(/\s+/g, " ").length;

  // 找到选区终点所在的文本节点，算出跨了多少个节点
  const endNode = resolveEndTextNode(range);
  const endIdx = endNode ? indexOf.get(endNode) : startIdx;
  const spanCount = endIdx === undefined ? 1 : endIdx - startIdx + 1;

  const context = contextAround(startNode, startOffset, quote.length);

  return {
    kind: "text",
    startNode: startIdx,
    startOffset,
    quote,
    quoteLength: rawLength,
    prefix: context.prefix,
    suffix: context.suffix,
    spanCount: Math.max(1, spanCount),
    // 全文偏移：换了结构、节点顺序变了也能靠它回到大致位置
    textPosition: textPositionOf(textNodes, startIdx, startOffset, rawLength),
  };
}

function firstTextIn(node) {
  if (!node) return null;
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT, {
    acceptNode(n) {
      if (!(n.nodeValue || "").trim()) return NodeFilter.FILTER_REJECT;
      const parent = n.parentElement;
      if (!parent || SKIP_TAGS.has(parent.tagName)) return NodeFilter.FILTER_REJECT;
      if (parent.closest("#html-anno-root, #html-anno-tooltip")) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  return walker.nextNode();
}

function resolveEndTextNode(range) {
  let node = range.endContainer;
  if (node.nodeType === Node.TEXT_NODE) return node;
  // 终点是元素时，取该元素结束前的最后一个文本节点
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  let last = null;
  let cur = walker.nextNode();
  while (cur) {
    if ((cur.nodeValue || "").trim()) last = cur;
    cur = walker.nextNode();
  }
  return last;
}

function contextAround(node, offset, length) {
  const text = node.nodeValue || "";
  const before = text.slice(Math.max(0, offset - CONTEXT_LEN), offset);
  const after = text.slice(offset + length, offset + length + CONTEXT_LEN);
  return { prefix: before, suffix: after };
}

/**
 * 按锚点找到文档中对应的 Range。
 *
 * @param {object} anchor
 * @param {Array<{node: Text, text: string}>} textNodes 可复用的文本节点列表
 * @returns {Range|null}
 */
/** 把全文拼成一个字符串，并记录每个字符属于哪个节点。 */
function flattenText(nodes) {
  let all = "";
  const map = [];
  for (let i = 0; i < nodes.length; i++) {
    const t = nodes[i].text || "";
    for (let j = 0; j < t.length; j++) map.push({ i, j });
    all += t;
  }
  return { all, map };
}

/** 由「全文偏移」造一个 Range。 */
function rangeFromPosition(pos, length, nodes) {
  const { all, map } = flattenText(nodes);
  const start = clamp(pos, 0, Math.max(0, all.length - length));
  const end = Math.min(all.length, start + length);
  if (end <= start) return null;
  const s = map[start];
  const e = map[end - 1];
  if (!s || !e) return null;
  const range = document.createRange();
  try {
    range.setStart(nodes[s.i].node, s.j);
    range.setEnd(nodes[e.i].node, e.j + 1);
  } catch (err) {
    return null;
  }
  return range.validateRange ? range : range;
}

/**
 * 在记录的全文偏移附近找原文。
 *
 * 节点被删/被插之后，序号会整体错位，但全文偏移只会线性移动。
 * 所以先按偏移取一段，再用前后文确认是不是同一处。
 */
function tryFuzzyAtPosition(anchor, nodes) {
  const pos = anchor.textPosition;
  if (!pos || typeof pos.start !== "number") return null;
  const { all } = flattenText(nodes);
  const len = Math.max(1, Number(anchor.quoteLength) || anchor.quote.length);
  const radius = 400;

  let best = null;
  let bestScore = 0;
  const from = Math.max(0, pos.start - radius);
  const to = Math.min(all.length, pos.start + radius);

  for (let at = from; at + len <= to; at++) {
    const score = contextScore(all, at, len, anchor);
    if (score > bestScore) {
      bestScore = score;
      best = at;
    }
  }
  // 上下文对得上过半才认，否则宁可失败
  if (best === null || bestScore < 0.5) return null;
  return rangeFromPosition(best, len, nodes);
}

/**
 * 全文模糊搜索：原文改过字，但前后文还能对上。
 * 按锚点附近的高频片段逐段尝试，找到就停。
 */
function tryFuzzySearch(anchor, nodes) {
  const { all } = flattenText(nodes);
  const quote = String(anchor.quote || "");
  const len = Math.max(1, Number(anchor.quoteLength) || quote.length);
  const normalized = quote.replace(/\s+/g, "");
  if (!normalized) return null;

  // 取原文中间和开头各一段当探针，避免一整句都要对上才认
  const probes = [];
  const chunk = Math.max(4, Math.min(10, Math.floor(normalized.length / 3)));
  const pushProbe = (s) => {
    if (s && s.length >= 4 && !probes.includes(s)) probes.push(s);
  };
  pushProbe(normalized.slice(0, chunk));
  pushProbe(normalized.slice(Math.floor(normalized.length / 2), Math.floor(normalized.length / 2) + chunk));
  pushProbe(normalized.slice(-chunk));

  const flatAll = all.replace(/\s+/g, "");
  let best = null;
  let bestScore = 0;
  for (const probe of probes) {
    let at = flatAll.indexOf(probe);
    let guard = 0;
    while (at !== -1 && guard++ < 50) {
      const score = contextScore(all, at, len, anchor);
      if (score > bestScore) {
        bestScore = score;
        best = at;
      }
      at = flatAll.indexOf(probe, at + 1);
    }
  }
  if (best === null || bestScore < 0.5) return null;
  return rangeFromPosition(best, len, nodes);
}

/** 原文位置 at 处，前后文和锚点记录的吻合度（0~1）。 */
function contextScore(all, at, len, anchor) {
  const prefix = String(anchor.prefix || "");
  const suffix = String(anchor.suffix || "");
  let hit = 0;
  let total = 0;
  if (prefix) {
    const before = all.slice(Math.max(0, at - prefix.length), at);
    total += 1;
    if (before.endsWith(prefix)) hit += 1;
    else if (before && prefix && commonTail(before, prefix) >= Math.min(8, prefix.length)) hit += 0.5;
  }
  if (suffix) {
    const after = all.slice(at + len, at + len + suffix.length);
    total += 1;
    if (after.startsWith(suffix)) hit += 1;
    else if (after && suffix && commonHead(after, suffix) >= Math.min(8, suffix.length)) hit += 0.5;
  }
  return total ? hit / total : 0;
}

function commonTail(a, b) {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n += 1;
  return n;
}

function commonHead(a, b) {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n += 1;
  return n;
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function resolveAnchor(anchor, textNodes) {
  if (!anchor) return null;
  // 元素锚点交给 element.js，这里只处理文字锚点
  if (anchor.kind === "element") {
    return window.__htmlAnnoElement ? window.__htmlAnnoElement.resolve(anchor) : null;
  }
  if (typeof anchor.quote !== "string" || !anchor.quote) return null;
  const nodes = textNodes || collectTextNodes();
  if (!nodes.length) return null;

  return resolveAnchorDetailed(anchor, nodes).range;
}

/**
 * 和 resolveAnchor 一样，但额外告诉调用方这次定位有多可信。
 * quality: exact / fuzzy / null
 */
function resolveAnchorDetailed(anchor, textNodes) {
  if (!anchor) return { range: null, quality: null };

  if (anchor.kind === "element") {
    const api = window.__htmlAnnoElement;
    if (!api) return { range: null, quality: null };
    const detail = api.resolveDetailed ? api.resolveDetailed(anchor) : { el: api.resolve(anchor), quality: "exact" };
    if (!detail.el) return { range: null, quality: null, element: null };
    return { range: null, quality: detail.quality || "exact", element: detail.el };
  }

  if (typeof anchor.quote !== "string" || !anchor.quote) return { range: null, quality: null };
  const nodes = textNodes || collectTextNodes();
  if (!nodes.length) return { range: null, quality: null };

  // 任何定位异常都当作「定位失败」处理，不能让一条脏批注打断整个页面
  try {
    // 1. 序号命中且文字对得上
    const exact = tryExactAnchor(anchor, nodes);
    if (exact) return { range: exact, quality: "exact" };

    // 2. 序号位置文字被改了几个字
    const nearNode = tryFuzzyAtPosition(anchor, nodes);
    if (nearNode) return { range: nearNode, quality: "fuzzy" };

    // 3. 全文搜原文 + 前后文（精确）
    const found = trySearchAnchor(anchor, nodes);
    if (found) return { range: found, quality: "exact" };

    // 4. 全文模糊：原文改过字，但前后文还在
    const fuzzy = tryFuzzySearch(anchor, nodes);
    if (fuzzy) return { range: fuzzy, quality: "fuzzy" };

    return { range: null, quality: null };
  } catch (err) {
    console.warn("[html-anno] 锚点定位异常，已跳过这条批注", err);
    return { range: null, quality: null };
  }
}

function tryExactAnchor(anchor, nodes) {
  const entry = nodes[anchor.startNode];
  if (!entry) return null;
  const text = entry.text;
  const offset = Number(anchor.startOffset);

  // 偏移必须落在该节点内，否则是脏数据（文件被别处改过、节点被合并过），
  // 直接放弃精确匹配交给搜索兜底，绝不能把越界值喂给 Range.setStart。
  if (!Number.isFinite(offset) || offset < 0 || offset > text.length) return null;

  // 单节点批注：直接校验片段时间
  if (!anchor.spanCount || anchor.spanCount <= 1) {
    const slice = text.slice(offset, offset + anchor.quote.length);
    if (normalizeWs(slice) !== normalizeWs(anchor.quote)) return null;
    const range = document.createRange();
    range.setStart(entry.node, offset);
    range.setEnd(entry.node, Math.min(text.length, offset + anchor.quote.length));
    return range;
  }

  // 跨节点批注：只校验起点这一截文字是原文的开头，不做整句匹配。
  // 原文跨了几个节点时，起点节点里只有开头那一小段，
  // 拿整句去比必然失配（跨元素定位失败的根因）。
  const startAvail = text.length - offset;
  const startLen = Math.min(startAvail, anchor.quote.length);
  const head = text.slice(offset, offset + startLen);
  const expectedHead = normalizeWs(anchor.quote).slice(0, normalizeWs(head).length);
  if (!normalizeWs(head) || normalizeWs(head) !== expectedHead) {
    return null;
  }

  // 终点按 quote 长度在快照里逐节点累加，而不是只用节点数推——
  // 跨节点时 spanCount 只是提示，真正的边界由字符数决定。
  const range = document.createRange();
  range.setStart(entry.node, offset);

  // quoteLength 是建锚点时记下的原始长度；脏数据可能给负数或天文数字，
  // 收敛到「全文总长以内、至少等于 quote 长度」，避免退化成整段
  const totalLen = nodes.reduce((sum, n) => sum + n.text.length, 0);
  let remaining = Number(anchor.quoteLength);
  if (!Number.isFinite(remaining) || remaining < anchor.quote.length || remaining > totalLen) {
    remaining = anchor.quote.length;
  }
  let idx = anchor.startNode;
  let consumed = 0;
  while (idx < nodes.length && remaining > 0) {
    const cur = nodes[idx];
    const len = cur.text.length;
    if (idx === anchor.startNode) {
      const avail = len - offset;
      consumed = Math.min(avail, remaining);
      remaining -= consumed;
      if (remaining <= 0) {
        range.setEnd(cur.node, offset + consumed);
        return range;
      }
      idx += 1;
      continue;
    }
    consumed = Math.min(len, remaining);
    remaining -= consumed;
    if (remaining <= 0) {
      range.setEnd(cur.node, consumed);
      return range;
    }
    idx += 1;
  }

  // 走完了还没凑够：说明原文比快照长，退到最后一个能落点的地方
  const last = nodes[Math.min(nodes.length - 1, idx)];
  if (!last) {
    range.setEnd(entry.node, text.length);
    return range;
  }
  range.setEnd(last.node, last.text.length);
  return range;
}

function trySearchAnchor(anchor, nodes) {
  const quote = normalizeWs(anchor.quote);
  if (!quote) return null;
  const prefix = normalizeWs(anchor.prefix || "");
  const suffix = normalizeWs(anchor.suffix || "");

  const hits = [];
  for (let i = 0; i < nodes.length; i++) {
    const text = nodes[i].text;
    let from = 0;
    for (;;) {
      const at = text.indexOf(anchor.quote, from);
      if (at === -1) break;
      hits.push({ idx: i, offset: at });
      from = at + 1;
      if (hits.length > 200) break;
    }
  }
  if (!hits.length) {
    // 原文可能被空白规范化过，退一步用规范化文本再搜一次
    for (let i = 0; i < nodes.length; i++) {
      const normalized = normalizeWs(nodes[i].text);
      const at = normalized.indexOf(quote);
      if (at !== -1) hits.push({ idx: i, offset: at });
    }
  }
  if (!hits.length) return null;

  // 有多个候选时用前后文打分挑最像的那个
  let best = hits[0];
  let bestScore = -1;
  for (const hit of hits) {
    const text = nodes[hit.idx].text;
    const before = normalizeWs(text.slice(Math.max(0, hit.offset - CONTEXT_LEN), hit.offset));
    const after = normalizeWs(text.slice(hit.offset + anchor.quote.length, hit.offset + anchor.quote.length + CONTEXT_LEN));
    let score = 0;
    if (prefix && before.endsWith(prefix)) score += 2;
    if (suffix && after.startsWith(suffix)) score += 2;
    if (prefix && before.includes(prefix.slice(-8))) score += 1;
    if (suffix && after.includes(suffix.slice(0, 8))) score += 1;
    if (score > bestScore) {
      bestScore = score;
      best = hit;
    }
  }

  const entry = nodes[best.idx];
  const range = document.createRange();
  const end = Math.min(entry.text.length, best.offset + anchor.quote.length);
  range.setStart(entry.node, best.offset);
  range.setEnd(entry.node, end);
  return range;
}

function normalizeWs(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

// 供 content.js 使用。本文件必须在 content.js 之前加载（见 manifest.json）。
window.__htmlAnnoAnchor = {
  collectTextNodes,
  buildAnchorFromSelection,
  resolveAnchor,
  resolveAnchorDetailed,
  normalizeWs,
  isOwnNode,
};
}
