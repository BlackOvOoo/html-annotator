/* 允许重复注入：已经加载过就整体跳过，
   否则顶层的 const / function 会与上一次的声明冲突，
   整个注入批次都会失败。 */
if (window.__htmlAnnoElement) {
  /* 复用现有实例 */
} else {
/**
 * 元素锚点：给「整个元素」加批注，比如某个按钮、某张卡片、某个图表。
 *
 * 和文字锚点的取舍不同：
 *   文字靠「第几个文本节点 + 上下文」定位，元素靠「CSS 选择器 + 文本指纹」定位。
 *   选择器最精确但最脆（类名改了、结构变了就失效），
 *   所以再存一份「元素文字 + 标签名 + 位置序号」做兜底。
 *
 * 还原顺序：
 *   1. 选择器直接命中，且文字指纹对得上 → 采用
 *   2. 选择器命中但文字对不上 → 视为结构已变，降级
 *   3. 按「标签名 + 文字指纹 + 同类型序号」重新找
 *   4. 都失败 → 标记定位失败
 */
(function () {
  "use strict";

  /** 这些元素不适合做批注目标（不可见或没有视觉范围）。 */
  const SKIP_TAGS = new Set([
    "HTML", "HEAD", "BODY", "SCRIPT", "STYLE", "META", "LINK", "TITLE",
    "NOSCRIPT", "TEMPLATE", "BR", "HR",
  ]);

  /** 插件自己的 DOM 不参与拾取。 */
  function isOwnNode(el) {
    if (!el || !el.closest) return false;
    return Boolean(el.closest("#html-anno-root, #html-anno-tooltip, #html-anno-handle"));
  }

  /** 元素是否可以被拾取：可见、有尺寸、不是插件自身。 */
  function isPickable(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (SKIP_TAGS.has(el.tagName)) return false;
    if (isOwnNode(el)) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    // 大容器做批注没有意义，点到的永远是整页
    if (rect.width * rect.height > window.innerWidth * window.innerHeight * 0.85) return false;
    return true;
  }

  /**
   * 给元素生成一个稳定的 CSS 选择器。
   *
   * 优先用 id（最稳），其次用 data-* 属性，最后用「标签 + class」的路径。
   * 路径层数限制在 4 层，太长既难读也容易失效。
   */
  function buildSelector(el) {
    if (!el || !el.tagName) return "";
    if (el.id && !/^\d/.test(el.id)) {
      return `#${cssEscape(el.id)}`;
    }

    // data-testid / data-guide 这类语义属性比 class 稳
    for (const attr of ["data-testid", "data-test", "data-guide", "data-id", "name"]) {
      const value = el.getAttribute && el.getAttribute(attr);
      if (value) {
        return `${el.tagName.toLowerCase()}[${attr}="${cssEscape(value)}"]`;
      }
    }

    const parts = [];
    let node = el;
    let depth = 0;
    while (node && node.nodeType === Node.ELEMENT_NODE && depth < 4) {
      let part = node.tagName.toLowerCase();
      const cls = stableClasses(node);
      if (cls.length) part += `.${cls.map(cssEscape).join(".")}`;

      // 同一父级下多个同名兄弟时加序号
      const parent = node.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.tagName === node.tagName);
        if (same.length > 1) {
          part += `:nth-of-type(${same.indexOf(node) + 1})`;
        }
      }
      parts.unshift(part);
      if (node.id && !/^\d/.test(node.id)) {
        parts[0] = `#${cssEscape(node.id)}`;
        break;
      }
      node = parent;
      depth += 1;
    }
    return parts.join(" > ");
  }

  /**
   * 只保留适合进选择器的 class。
   *
   * 三条排除规则：
   *   1. 插件自己加的运行时标记（html-anno-*）——这些在拾取结束后就被移除了，
   *      写进选择器会让锚点立刻失效（踩过的坑）
   *   2. 带长哈希的（构建产物，如 sc-bdVaJa、css-1x2y3z）
   *   3. 过长的
   */
  function stableClasses(el) {
    const raw = (el.getAttribute && el.getAttribute("class")) || "";
    return raw
      .split(/\s+/)
      .filter((c) => {
        if (!c || c.length >= 40) return false;
        if (c.startsWith("html-anno-")) return false;
        if (/^__anno/.test(c)) return false;
        if (/[0-9a-f]{4,}/i.test(c)) return false;
        return true;
      })
      .slice(0, 2);
  }

  function cssEscape(value) {
    if (window.CSS && typeof window.CSS.escape === "function") return window.CSS.escape(value);
    return String(value).replace(/([^\w-])/g, "\\$1");
  }

  /** 取元素的文字指纹：自身文字（不含子元素文字）优先，没有就用整块文字。 */
  function textFingerprint(el) {
    const own = Array.from(el.childNodes)
      .filter((n) => n.nodeType === Node.TEXT_NODE)
      .map((n) => n.nodeValue || "")
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (own) return own.slice(0, 120);
    const whole = (el.textContent || "").replace(/\s+/g, " ").trim();
    return whole.slice(0, 120);
  }

  /** 元素在同标签兄弟里的位置，作为最后兜底。 */
  function siblingIndex(el) {
    const parent = el.parentElement;
    if (!parent) return 0;
    const same = Array.from(parent.children).filter((c) => c.tagName === el.tagName);
    return same.indexOf(el);
  }

  /**
   * 由元素生成锚点。
   * @param {Element} el
   * @returns {object|null}
   */
  function buildAnchor(el) {
    if (!el || !el.tagName) return null;
    const fp = textFingerprint(el);
    return {
      kind: "element",
      selector: buildSelector(el),
      tag: el.tagName.toLowerCase(),
      text: fp,
      textHash: hashText(fp),
      siblingIndex: siblingIndex(el),
      position: (() => {
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.left + window.scrollX), y: Math.round(r.top + window.scrollY) };
      })(),
      // 批注时元素的矩形，用于找不到时给个大概位置的提示
      rect: (() => {
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.left), y: Math.round(r.top + window.scrollY) };
      })(),
    };
  }

  /**
   * 按锚点找元素。
   * @param {object} anchor
   * @returns {Element|null}
   */
  /**
   * 按锚点找元素。返回 { el, quality }，quality 为 exact / fuzzy / null。
   *
   * 为什么不再用「选择器命中就接受」：节点被删之后，同 tag 的序号会整体前移，
   * 盲接受会把批注挂到内容完全不同的元素上——比定位失败更糟。
   * 所以任何一条路径都要过文字校验，差异大就拒绝。
   */
  function resolveDetailed(anchor) {
    if (!anchor || anchor.kind !== "element") return { el: null, quality: null };

    // 1. 选择器命中
    const selectorUsable = anchor.selector && !/html-anno-|__anno/.test(anchor.selector);
    if (selectorUsable) {
      let hit = null;
      try {
        hit = document.querySelector(anchor.selector);
      } catch (err) {
        hit = null;
      }
      if (hit) {
        const { level } = matchLevel(hit, anchor);
        if (level === "exact") return { el: hit, quality: "exact" };
        if (level === "fuzzy") return { el: hit, quality: "fuzzy" };
        // 选择器命中了，但文字差太远——说明这个位置已经不是原来的元素
      }
    }

    // 2. 跳过选择器，按内容重新找（元素被移动、换了标签都能救）
    const candidates = [];
    const tags = anchor.tag ? document.getElementsByTagName(anchor.tag) : document.querySelectorAll("*");
    for (const el of Array.from(tags)) {
      if (isOwnNode(el)) continue;
      const { level } = matchLevel(el, anchor);
      if (level === "exact") candidates.push({ el, level: "exact" });
      else if (level === "fuzzy") candidates.push({ el, level: "fuzzy" });
    }

    if (candidates.length) {
      // 精确命中优先；同类里再按选择器相似度和位置排序
      candidates.sort((a, b) => {
        if (a.level !== b.level) return a.level === "exact" ? -1 : 1;
        return positionDistance(a.el, anchor) - positionDistance(b.el, anchor);
      });
      const best = candidates[0];
      // 有多个精确命中时说明文字指纹不唯一，降级为模糊，提示用户复查
      const quality = best.level === "exact" && candidates.filter((c) => c.level === "exact").length > 1
        ? "fuzzy"
        : best.level;
      return { el: best.el, quality };
    }

    return { el: null, quality: null };
  }

  /** 简版：只要元素，不在乎精度。 */
  function resolve(anchor) {
    return resolveDetailed(anchor).el;
  }

  /** 文档绝对坐标的距离，用于在多个候选里排序。 */
  function positionDistance(el, anchor) {
    const want = anchor.position;
    if (!want) return 0;
    const rect = el.getBoundingClientRect();
    const x = rect.left + window.scrollX;
    const y = rect.top + window.scrollY;
    return Math.hypot(x - want.x, y - want.y) || 0;
  }

  /**
   * 比较元素与锚点的文字吻合程度。
   *
   * exact — 哈希一致，或归一化后完全相同
   * fuzzy — 相似度够高（内容改过，但看得出是同一块）
   * null  — 差太远，不是同一块内容
   */
  function matchLevel(el, anchor) {
    const got = textFingerprint(el) + "";
    const want = String(anchor.text || "");
    if (!want.trim()) return { level: null, ratio: 0 };

    // 记录过哈希且一致，直接算精确
    if (anchor.textHash && anchor.textHash === hashText(got)) return { level: "exact", ratio: 1 };

    const a = normalizeText(got);
    const b = normalizeText(want);
    if (!a || !b) return { level: null, ratio: 0 };
    if (a === b) return { level: "exact", ratio: 1 };

    const ratio = similarity(a, b);
    if (ratio >= 0.9) return { level: "exact", ratio };
    if (ratio >= 0.6) return { level: "fuzzy", ratio };
    return { level: null, ratio };
  }

  function normalizeText(s) {
    return String(s || "").replace(/\s+/g, "").trim();
  }

  /** 相似度：短串在长串里的最佳覆盖比，够用且不用引入 diff 库。 */
  function similarity(a, b) {
    const short = a.length <= b.length ? a : b;
    const long = a.length <= b.length ? b : a;
    if (!short.length) return 0;
    if (long.includes(short)) return short.length / long.length;
    // 滑动窗口找最长公共片段
    let best = 0;
    for (let len = short.length; len > 0 && best === 0; len -= Math.max(1, Math.floor(short.length / 8))) {
      for (let i = 0; i + len <= short.length; i++) {
        if (long.includes(short.slice(i, i + len))) {
          best = len;
          break;
        }
      }
    }
    return best / long.length;
  }

  /** 32 位字符串哈希，只用来判等，不做安全用途。 */
  function hashText(s) {
    let h = 5381;
    const t = String(s || "");
    for (let i = 0; i < t.length; i++) {
      h = ((h << 5) + h + t.charCodeAt(i)) >>> 0;
    }
    return h.toString(36);
  }

  window.__htmlAnnoElement = {
    isPickable,
    isOwnNode,
    buildSelector,
    buildAnchor,
    resolve,
    resolveDetailed,
    textFingerprint,
    hashText,
    similarity,
  };
})();
}
