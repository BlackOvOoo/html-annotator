/**
 * HTML 批注 content script。
 *
 * 数据链路：
 *   页面里划词 → 生成锚点（anchor.js）→ 存进内存 + 高亮
 *   点扩展图标 → 序列化整份文档 + 批注 JSON（save-file.js）→ 下载覆盖原文件
 *
 * 文件里的数据是唯一真相：只有点「保存到文件」才会写进 HTML。
 * 另外用 sessionStorage 存一份「未保存草稿」，刷新页面不会丢批注；
 * 换标签页打开则不复用，避免把 A 文档的批注带到 B 文档。
 */
(function () {
  "use strict";

  if (window.__htmlAnnoLoaded) return;
  window.__htmlAnnoLoaded = true;

  // SVG 只做图标用，这里用文本符号省一次请求，file:// 下更稳
  const PAYLOAD_ID = "__html_annotations__";
  const HIGHLIGHT_CLASS = "html-anno-hl";
  const ACTIVE_CLASS = "html-anno-hl--active";
  const STALE_CLASS = "html-anno-hl--stale";
  const SVG_NS = "http://www.w3.org/2000/svg";
  const CONNECTOR_ID = "html-anno-connectors";

  /** @type {Array<object>} 本页批注，按创建顺序 */
  let annotations = [];
  /** @type {Map<string, {range: Range|null, stale: boolean}>} 锚点 id → 定位结果 */
  let marks = new Map();
  /** 当前活动批注 id */
  let activeId = null;
  let panelEl = null;
  let tooltipEl = null;
  let listEl = null;
  let handleEl = null;
  let pendingSelection = null;
  let seq = 0;
  /** 是否存在未保存草稿（用于提示和关闭确认） */
  let hasDraft = false;

  const uid = () => `a${Date.now().toString(36)}${(seq++).toString(36)}`;

  /**
   * 未保存批注的草稿键。
   *
   * 用 sessionStorage 而不是 localStorage：
   *   - sessionStorage 只活到标签页关闭，刷新保留、换标签页不共享，
   *     正合「刷新别丢，但别串到别的文档」这个需求
   *   - localStorage 会跨标签页、跨时间残留，容易出现「打开新文档却冒出旧批注」
   * 键里带 documentUrl，双保险。
   */
  const DRAFT_KEY = `html-anno-draft:${location.href.split("#")[0]}`;

  /** 读取未保存草稿。 */
  function readDraft() {
    try {
      const raw = sessionStorage.getItem(DRAFT_KEY);
      if (!raw) return null;
      const data = JSON.parse(raw);
      return Array.isArray(data && data.items) ? data : null;
    } catch (err) {
      return null;
    }
  }

  /** 写入未保存草稿；草稿为空时删掉键。 */
  function writeDraft(items) {
    try {
      if (!items || !items.length) {
        sessionStorage.removeItem(DRAFT_KEY);
        return;
      }
      sessionStorage.setItem(DRAFT_KEY, JSON.stringify({
        savedAt: new Date().toISOString(),
        items,
      }));
    } catch (err) {
      console.warn("[html-anno] 草稿写入失败", err);
    }
  }

  /** 清掉草稿（保存成功后调用）。 */
  function clearDraft() {
    try {
      sessionStorage.removeItem(DRAFT_KEY);
    } catch (err) {}
  }

  /** 内存里的批注有变化就同步到草稿。 */
  function syncDraft() {
    writeDraft(annotations);
  }

  /* ---------------------------------------------------------------- 启动 */

  /**
   * 拆掉文件里写死的高亮 <mark>。
   *
   * 文件里存了一份「给人直接看」的 <mark>，插件接手后要用自己的 span 重新画，
   * 不拆就会出现两层高亮叠加、而且 mark 里的文字会干扰锚点序号。
   */
  function unwrapSavedMarks() {
    for (const mark of Array.from(document.querySelectorAll("mark.__anno"))) {
      const parent = mark.parentNode;
      if (!parent) continue;
      while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
      parent.removeChild(mark);
      parent.normalize();
    }
    // 元素批注在文件里是「类 + 角标」，一并拆掉，交给插件按 JSON 重新画
    for (const el of Array.from(document.querySelectorAll(".__anno-el"))) {
      el.classList.remove("__anno-el");
      delete el.dataset.anno;
      if (el.getAttribute("title") !== null) el.removeAttribute("title");
      for (const badge of Array.from(el.querySelectorAll(":scope > .__anno-el-badge"))) {
        badge.remove();
      }
    }
    // 文件里的侧边栏、样式和交互脚本都移除，插件用自己的
    for (const aside of Array.from(document.querySelectorAll("aside.__anno-list, #__anno_list__"))) {
      aside.remove();
    }
    for (const style of Array.from(document.querySelectorAll("#__anno_style__"))) {
      style.remove();
    }
    for (const script of Array.from(document.querySelectorAll("#__anno_script__"))) {
      script.remove();
    }
  }

  function boot() {
    // 先清掉文件里写给读者看的高亮和列表，再按 JSON 还原成可编辑状态
    unwrapSavedMarks();
    buildPanel();
    buildTooltip();

    // 文件里存的是「已保存」的批注；草稿是刷新前还没保存的改动
    const fromFile = readPayload();
    const draft = readDraft();
    hasDraft = Boolean(draft && draft.items.length);

    if (hasDraft) {
      // 草稿更新：以草稿为准，但文件里被删掉的批注不能复活——草稿就是完整快照
      annotations = draft.items
        .filter((item) => item && typeof item.body === "string" && item.anchor)
        .map((item) => ({
          id: String(item.id || uid()),
          body: String(item.body),
          author: item.author ? String(item.author) : "",
          createdAt: String(item.createdAt || new Date().toISOString()),
          updatedAt: item.updatedAt ? String(item.updatedAt) : "",
          color: item.color || "yellow",
        status: item.status === "resolved" ? "resolved" : "open",
        replies: Array.isArray(item.replies) ? item.replies : [],
        anchor: item.anchor,
        }));
      console.info("[html-anno] 已从草稿恢复未保存的批注", annotations.length, "条");
    } else {
      annotations = fromFile;
    }

    reanchor();

    document.addEventListener("selectionchange", onSelectionChange, true);
    document.addEventListener("mousedown", onDocumentMouseDown, true);
    document.addEventListener("keydown", onKeyDown, true);

    // 兜底扫描：任何以 __anno- 开头的残留类都清掉，避免和插件样式打架
    for (const node of Array.from(document.querySelectorAll('[class*="__anno"]'))) {
      for (const cls of Array.from(node.classList)) {
        if (cls.startsWith("__anno")) node.classList.remove(cls);
      }
    }

    // 页面可能异步渲染内容，晚一点再补一次定位
    if (document.readyState !== "complete") {
      window.addEventListener("load", () => reanchor(), { once: true });
    }
    // 滚动/缩放时连线要跟着重画
    window.addEventListener("scroll", scheduleConnectors, { passive: true });
    window.addEventListener("resize", scheduleConnectors, { passive: true });

    // 页面动态渲染后自动重挂高亮
    startObserver();

    // 侧栏默认收起：只显示右侧常驻把手，不占正文宽度。
    // 有批注时在把手上标个数字，提示「这里有几条」。
    if (handleEl) {
      handleEl.classList.add("html-anno-handle-show");
      handleEl.textContent = handleLabel();
    }
  }

  /** 读取写在文件里的批注数据。 */
  function readPayload() {
    const node = document.getElementById(PAYLOAD_ID);
    if (!node) return [];
    try {
      const data = JSON.parse(node.textContent || "{}");
      const items = Array.isArray(data.items) ? data.items : [];
      return items
        .filter((item) => item && typeof item.body === "string" && item.anchor)
        .map((item) => ({
          id: String(item.id || uid()),
          body: String(item.body),
          author: item.author ? String(item.author) : "",
          createdAt: String(item.createdAt || new Date().toISOString()),
          updatedAt: item.updatedAt ? String(item.updatedAt) : "",
          color: item.color || "yellow",
        status: item.status === "resolved" ? "resolved" : "open",
        replies: Array.isArray(item.replies) ? item.replies : [],
        anchor: item.anchor,
        }));
    } catch (err) {
      console.warn("[html-anno] 批注数据损坏，已跳过", err);
      return [];
    }
  }

  /* -------------------------------------------------------------- 定位与高亮 */

  /** 把内存里的批注重新挂回文档，并画高亮。 */
  function reanchor() {
    const signatureBefore = textSignatureOf();
    clearHighlights();
    // clearHighlights 连"正在编辑的预览高亮"一起清掉了，
    // 但那条批注还没入库，下面重画也不会带上它。所以清完立刻补回来。
    const hadPreview = Boolean(pendingTextAnchor);
    marks = new Map();

    // 关键：锚点里的 startNode 是「文件里那份干净 DOM」的序号。
    // 一旦给第一条批注画了高亮，文本节点会被拆开，序号全部后移，
    // 后面每条批注按新序号去查必然对不上——所以必须先拿同一份快照
    // 把所有批注的 Range 全部算完，最后再统一画高亮。
    const textNodes = window.__htmlAnnoAnchor.collectTextNodes();
    const resolved = [];
    for (let i = 0; i < annotations.length; i++) {
      const anno = annotations[i];
      const num = i + 1;
      if (anno.anchor && anno.anchor.kind === "element") {
        const detail = window.__htmlAnnoElement.resolveDetailed(anno.anchor);
        const el = detail.el;
        marks.set(anno.id, { range: null, element: el, quality: detail.quality, stale: !el });
        if (el) resolved.push({ element: el, id: anno.id, num, quality: detail.quality, color: anno.color });
      } else {
        const detail = window.__htmlAnnoAnchor.resolveAnchorDetailed(anno.anchor, textNodes);
        marks.set(anno.id, { range: detail.range, quality: detail.quality, stale: !detail.range });
        if (detail.range) {
          resolved.push({ range: detail.range, id: anno.id, quality: detail.quality, color: anno.color });
        }
      }
    }

    for (const item of resolved) {
      try {
        if (item.element) markElement(item.element, item.id, item.num, item.quality, item.color);
        else highlightRange(item.range, item.id, item.quality, item.color);
      } catch (err) {
        // 单条画失败不能影响其他批注
        console.warn("[html-anno] 高亮失败", item.id, err);
        marks.set(item.id, { range: null, element: null, quality: null, stale: true });
      }
    }
    if (hadPreview) renderPendingTextHighlight();
    renderList();

    // 重画完立刻刷新快照。
    // 插件拆文本节点产生的 characterData 记录，在下一次回调里拿新快照一比
    // 就会完全相等，从而被丢弃——否则「拆分 → 重算 → 再拆分」无限循环。
    textSignature = textSignatureOf();
    if (textSignature === signatureBefore) {
      // 内容确实没变，刚要触发的文字重算可以取消
      clearTimeout(textSettleTimer);
    }
  }

  /**
   * 元素批注的视觉表现：给元素加一圈虚线框 + 右上角编号角标。
   *
   * 不能用文字批注那套 span 包裹——元素不能包，包了会破坏布局。
   * 用 outline 而不是 border，因为 outline 不占空间，不会让页面抖动。
   */
  function markElement(el, annoId, num, quality, color) {
    el.classList.add("html-anno-el");
    if (quality === "fuzzy") el.classList.add("html-anno-el--fuzzy");
    if (color && color !== "yellow") el.classList.add(`html-anno-el--${color}`);
    el.dataset.annoFor = annoId;

    // 角标要贴到元素的定位上下文上
    if (window.getComputedStyle(el).position === "static") {
      el.style.position = "relative";
      el.dataset.annoForcedPosition = "1";
    }
    const badge = document.createElement("span");
    badge.className = "html-anno-el-badge";
    badge.textContent = String(num);
    el.appendChild(badge);
  }

  function highlightRange(range, annoId, quality, color) {
    // 逐文本节点包裹，跨元素也能高亮
    const nodes = [];
    const walker = document.createTreeWalker(
      range.commonAncestorContainer.nodeType === Node.TEXT_NODE
        ? range.commonAncestorContainer.parentNode
        : range.commonAncestorContainer,
      NodeFilter.SHOW_TEXT,
    );
    let node = walker.nextNode();
    while (node) {
      if (range.intersectsNode(node) && !window.__htmlAnnoAnchor.isOwnNode(node)) {
        nodes.push(node);
      }
      node = walker.nextNode();
    }

    // 先把每段要包的 [文本节点, 起, 止] 全部算好再动手。
    // 如果边拆边算，后面节点的字符偏移会因为前面的拆分而错位，
    // 会出现「高亮盖住邻居的一部分」——那正是重画互相触发的根源。
    const plans = [];
    for (const text of nodes) {
      const start = text === range.startContainer ? range.startOffset : 0;
      const end = text === range.endContainer ? range.endOffset : (text.nodeValue || "").length;
      if (end <= start) continue;
      plans.push({ text, start, end });
    }

    for (const plan of plans) {
      // 这个文本节点可能已经被上一条批注包过，先拆开再算
      const target = splitAt(plan.text, plan.start, plan.end);
      if (!target) continue;

      const span = document.createElement("span");
      span.className = HIGHLIGHT_CLASS;
      if (quality === "fuzzy") span.classList.add("html-anno-hl--fuzzy");
      if (color && color !== "yellow") span.classList.add(`html-anno-hl--${color}`);
      span.dataset.annoId = annoId;
      span.dataset.annoQuality = quality || "exact";
      span.title = quality === "fuzzy" ? "正文改动过，批注位置可能是推断出来的" : "";
      target.parentNode.insertBefore(span, target);
      span.appendChild(target);

      // 包好之后，后续计划里的「同一文本节点」已经换了内容，
      // 直接跳过它，否则会在错误的偏移上再切一刀
      for (const other of plans) {
        if (other !== plan && other.text === plan.text) other.text = span.firstChild;
      }
    }
  }

  /** 把文本节点在 [start,end) 切出来，返回那段文本节点。 */
  function splitAt(textNode, start, end) {
    const value = textNode.nodeValue || "";
    if (start >= end || end > value.length) return null;

    let node = textNode;
    if (start > 0) {
      node = node.splitText(start);
    }
    const length = end - start;
    if (length < (node.nodeValue || "").length) {
      node.splitText(length);
    }
    return node;
  }

  /**
   * 重算时记下当前文档的文字快照。
   *
   * 重画高亮本身会把文本节点拆开，这会触发 characterData 观察记录。
   * 重算结束后拿新快照一比：纯文字内容没变，就说明这些记录是插件自己
   * 拆分节点造成的，必须丢弃；否则「拆分 → 重算 → 又拆分」会无限循环，
   * 表现就是鼠标一悬停高亮就不停地闪。
   */
  let textSignature = "";

  function textSignatureOf() {
    let out = "";
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let t = walker.nextNode();
    while (t) {
      out += t.nodeValue || "";
      t = walker.nextNode();
    }
    return (out.length + ":" + out).slice(0, 200000);
  }

  function clearHighlights() {
    // 先清元素批注：角标、虚线框、临时定位上下文
    for (const el of Array.from(document.querySelectorAll(".html-anno-el"))) {
      el.classList.remove("html-anno-el");
      if (el.dataset.annoForcedPosition) {
        el.style.position = "";
        delete el.dataset.annoForcedPosition;
      }
      delete el.dataset.annoFor;
      for (const badge of Array.from(el.querySelectorAll(":scope > .html-anno-el-badge"))) {
        badge.remove();
      }
    }
    for (const span of Array.from(document.querySelectorAll(`.${HIGHLIGHT_CLASS}`))) {
      const parent = span.parentNode;
      if (!parent) continue;
      while (span.firstChild) parent.insertBefore(span.firstChild, span);
      parent.removeChild(span);
      parent.normalize();
    }
  }

  /* ------------------------------------------------------ 动态页面同步 */

  /**
   * 页面 DOM 变化后重新挂高亮。
   *
   * SPA 或异步渲染的页面会在批注画好之后替换节点，导致高亮丢失。
   * 用 MutationObserver 监听，做了防抖——一次渲染可能触发几百条变更，
   * 每条都重算会让页面卡死。
   */
  let reanchorTimer = 0;
  let observer = null;
  /** 结构变化连续到达的次数，用来决定轻量补挂还是全量重算 */
  let structuralHits = 0;

  /** 插件自己造出来的节点（侧栏、把手、提示、连线层）。 */
  function isPluginNode(node) {
    if (!node || node.nodeType !== 1) return false;
    const id = node.id || "";
    // 只按 id 判断：插件自建的容器都有唯一 id。
    // 不能按 class 判断——被删掉的批注目标元素身上正带着 .html-anno-el，
    // 那个删除必须算「相关变化」，否则不会重算、批注也就不会变成定位失败。
    return id === "html-anno-root" || id === "html-anno-handle" ||
      id === "html-anno-tooltip" || id === "html-anno-hoverbox" ||
      id === CONNECTOR_ID;
  }

  /** 节点自身或后代里是否含批注标记。 */
  function hasAnnoMark(node) {
    if (!node || node.nodeType !== 1) return false;
    const marks = "html-anno-el, html-anno-el-badge, .html-anno-hl";
    if (node.matches && node.matches(marks)) return true;
    return Boolean(node.querySelector && node.querySelector(marks));
  }

  /** 页面文字变化被忽略时，最多等这么久再强制重算一次，防止真改动漏掉。 */
  const TEXT_SETTLE_MS = 1200;
  let textSettleTimer = 0;

  /**
   * 只有「预先存在的批注标记被插件自己重画」这种改动才忽略。
   *
   * isOwnNode 会顺着父链找到侧栏根，导致「删掉整个被批注的 .note」
   * 这种真改动也被当成自己人忽略——之前就是这么漏的。
   * 这里改成：只要被增删的节点本身不属于插件 UI，就算文档变了。
   */
  function isOwnMark(node) {
    if (!node || node.nodeType !== 1) return false;
    return Boolean(
      node.matches &&
      node.matches(".html-anno-hl, .html-anno-el-badge, .html-anno-el, .html-anno-el--pending"),
    );
  }

  /**
   * 轻量同步：只把「内存里已定位、但页面上没了」的高亮补回去。
   *
   * 不做 clearHighlights + 全量重画，因此不会打断正在编辑的批注，
   * 也不会因为重画本身产生新的 DOM 变化而自激。
   */
  function syncHighlights() {
    const textNodes = window.__htmlAnnoAnchor.collectTextNodes();
    let lost = false;
    for (const anno of annotations) {
      const alive =
        document.querySelector(`.html-anno-hl[data-anno-id="${anno.id}"]`) ||
        document.querySelector(`.html-anno-el[data-anno-for="${anno.id}"]`);
      if (alive) continue;

      if (anno.anchor && anno.anchor.kind === "element") {
        const detail = window.__htmlAnnoElement.resolveDetailed(anno.anchor);
        if (!detail.el) {
          lost = true;
          continue;
        }
        try {
          markElement(detail.el, anno.id, annotations.indexOf(anno) + 1, detail.quality, anno.color);
          marks.set(anno.id, { range: null, element: detail.el, quality: detail.quality, stale: false });
        } catch (err) {
          lost = true;
        }
      } else {
        const detail = window.__htmlAnnoAnchor.resolveAnchorDetailed(anno.anchor, textNodes);
        if (!detail.range) {
          lost = true;
          continue;
        }
        try {
          highlightRange(detail.range, anno.id, detail.quality, anno.color);
          marks.set(anno.id, { range: detail.range, quality: detail.quality, stale: false });
        } catch (err) {
          lost = true;
        }
      }
    }
    return lost;
  }

  /**
   * 有没有「既没画在页面上、又确实找不到位置」的批注。
   *
   * 这是判定要不要全量重算的唯一依据：只要还挂得上，就维持轻量补挂，
   * 避免全量重画把正在编辑的东西冲掉；一旦挂不上，必须重算去标失败。
   */
  function hasUnresolvedAnnotations() {
    const textNodes = window.__htmlAnnoAnchor.collectTextNodes();
    for (const anno of annotations) {
      const alive =
        document.querySelector(`.html-anno-hl[data-anno-id="${anno.id}"]`) ||
        document.querySelector(`.html-anno-el[data-anno-for="${anno.id}"]`);
      if (alive) continue;
      if (anno.anchor && anno.anchor.kind === "element") {
        if (!window.__htmlAnnoElement.resolveDetailed(anno.anchor).el) return true;
      } else {
        if (!window.__htmlAnnoAnchor.resolveAnchorDetailed(anno.anchor, textNodes).range) return true;
      }
    }
    return false;
  }

  function startObserver() {
    if (observer || !document.body) return;
    observer = new MutationObserver((records) => {
      // 插件自己改动 DOM 也会触发，过滤掉，否则会无限循环
      let structural = false;
      let textOnly = false;
      for (const rec of records) {
        // attribute 变化（比如插件给什么加了 class）不触发重算。
        // 插件所有临时节点（高亮、预览、角标、toast）都是靠 class 表现状态的，
        // 所以这一层必须整个忽略，否则鼠标一悬停就会无限互踢。
        if (rec.type === "attributes") continue;
        if (rec.type === "characterData") {
          // 文字内容真的变了才算；插件自己拆分文本节点也会走到这里
          if (textSignature && textSignature === textSignatureOf()) continue;
          textOnly = true;
          continue;
        }
        const nodes = [...Array.from(rec.addedNodes), ...Array.from(rec.removedNodes)];
        if (!nodes.length) continue;
        // 插件自己的节点（toast 出现/消失、高亮重画）不算文档变化
        // 注意：不能把 .html-anno-el 当成「插件自己的节点」忽略——
        // 被删掉的批注目标元素身上正带着这个类，那条删除必须算文档变化，
        // 否则「元素被删」永远不会被识别成定位失败。
        const pluginOwned = (n) =>
          n.nodeType === 3 || isPluginNode(n) ||
          (n.nodeType === 1 &&
            n.matches &&
            n.matches(".html-anno-hl, .html-anno-el-badge, .html-anno-el--pending"));
        if (nodes.every(pluginOwned)) continue;
        // 剩下的才是真正的文档结构变化：
        // 包括「整块带着批注的元素被删掉」——那种情况必须重算，否则会漏报定位失败
        structural = true;
      }

      if (structural) {
        clearTimeout(reanchorTimer);
        reanchorTimer = setTimeout(() => {
          try {
            // 先轻量补挂：把还在的批注补回去，不打断编辑
            syncHighlights();
            // 再校对一遍：还有批注挂不上（目标被删/被替换）就必须重画成「定位失败」
            const unresolved = hasUnresolvedAnnotations();
            if (unresolved) reanchor();
          } catch (err) {
            console.warn("[html-anno] 动态重定位失败", err);
          }
        }, 260);
        return;
      }

      // 纯文字变化：可能只是页面在刷新内容，推迟重算。
      // 防抖期间如果发生了结构变化，上面那段会插进来，这里就作废。
      if (textOnly) {
        clearTimeout(textSettleTimer);
        textSettleTimer = setTimeout(() => {
          try {
            reanchor();
          } catch (err) {
            console.warn("[html-anno] 文字变化重定位失败", err);
          }
        }, TEXT_SETTLE_MS);
      }
    });
    // 只监听结构性变化。高亮/预览/draft 卡片都是插件自己动的，
    // 若在每次添加批注后都重算，会不断打断正在进行的编辑。
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  function stopObserver() {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    clearTimeout(reanchorTimer);
    clearTimeout(textSettleTimer);
  }

  /* ------------------------------------------------------------------ i18n */

  /** 取翻译；i18n.js 没加载时退回 key，保证脚本仍能跑。 */
  const t =
    (window.HtmlAnnoI18n && window.HtmlAnnoI18n.t) ||
    ((key) => key);

  /* ---------------------------------------------------------------- 侧栏 */

  /**
   * 把手上的文字。窄条放不下整句，只取第一个词，
   * 有批注时后缀数量（「批注 3」/「Notes 3」）。
   */
  function handleLabel() {
    const word = String(t("handleLabel")).split(" ")[0];
    return annotations.length ? `${word} ${annotations.length}` : word;
  }

  function buildPanel() {
    panelEl = document.createElement("div");
    panelEl.id = "html-anno-root";
    panelEl.innerHTML = `
      <div class="html-anno-head">
        <strong class="html-anno-title"></strong>
        <span class="html-anno-actions">
          <button type="button" class="html-anno-btn" data-act="pick" title="${t('btnPickTitle')}">${t('btnPick')}</button>
          <button type="button" class="html-anno-btn html-anno-btn--primary" data-act="save">${t('btnSave')}</button>
          <button type="button" class="html-anno-btn" data-act="close">${t('btnClose')}</button>
        </span>
      </div>
      <div class="html-anno-authorbar">
        <label>${t('authorLabel')}</label>
        <input type="text" class="html-anno-author-input" placeholder="${t('authorPlaceholder')}" maxlength="40" />
      </div>
      <div class="html-anno-filterbar">
        <span class="html-anno-seg">
          <button type="button" class="html-anno-filter" data-filter="all">${t('filterAll')}</button>
          <button type="button" class="html-anno-filter" data-filter="open">${t('filterOpen')}</button>
          <button type="button" class="html-anno-filter" data-filter="resolved">${t('filterResolved')}</button>
        </span>
        <span class="html-anno-filter-gap"></span>
        <button type="button" class="html-anno-op html-anno-copy" title="${t('btnCopyTitle')}">${t('btnCopy')}</button>
      </div>
      <div class="html-anno-list"></div>
    `;
    // 收起后贴在右边的小把手，永远可点，不会再出现「收起来就打不开」
    handleEl = document.createElement("button");
    handleEl.type = "button";
    handleEl.id = "html-anno-handle";
    handleEl.title = t("handleTitle");
    handleEl.textContent = handleLabel();
    handleEl.addEventListener("click", () => openPanel());
    initDrag();
    document.documentElement.appendChild(handleEl);
    document.documentElement.appendChild(panelEl);
    listEl = panelEl.querySelector(".html-anno-list");
    const authorInput = panelEl.querySelector(".html-anno-author-input");
    authorInput.value = readAuthor();
    authorInput.addEventListener("input", () => writeAuthor(authorInput.value));
    authorInput.addEventListener("click", (event) => event.stopPropagation());
    for (const btn of Array.from(panelEl.querySelectorAll(".html-anno-filter"))) {
      btn.addEventListener("click", () => {
        filterStatus = btn.dataset.filter;
        for (const b of Array.from(panelEl.querySelectorAll(".html-anno-filter"))) {
          b.classList.toggle("html-anno-filter--on", b === btn);
        }
        renderList();
      });
    }
    panelEl.querySelector(".html-anno-copy").addEventListener("click", copyAsMarkdown);

    panelEl.addEventListener("click", (event) => {
      const btn = event.target.closest("[data-act]");
      if (!btn) return;
      if (btn.dataset.act === "save") saveToFile();
      if (btn.dataset.act === "close") closePanel();
      if (btn.dataset.act === "pick") toggleElementPicker(btn);
    });
  }

  /* ------------------------------------------------------------- 侧栏拖动 */

  /**
   * 拖侧栏头部调整位置。
   *
   * 只允许左右两侧吸附（拖到屏幕左半边就贴左，右半边贴右），
   * 不做任意位置——批注栏是常驻面板，飘在中间会挡住正文。
   */
  let dragState = null;

  function initDrag() {
    const head = panelEl.querySelector(".html-anno-head");
    if (!head) return;
    head.classList.add("html-anno-head--draggable");
    head.addEventListener("mousedown", (event) => {
      // 点在按钮上不触发拖动
      if (event.target.closest("button")) return;
      dragState = { startX: event.clientX, startY: event.clientY, moved: false };
      document.addEventListener("mousemove", onDragMove);
      document.addEventListener("mouseup", onDragEnd, { once: true });
      event.preventDefault();
    });
  }

  function onDragMove(event) {
    if (!dragState) return;
    const dx = Math.abs(event.clientX - dragState.startX);
    const dy = Math.abs(event.clientY - dragState.startY);
    if (dx > 6 || dy > 6) dragState.moved = true;
    if (!dragState.moved) return;

    // 吸附：指针在屏幕左半边就贴左，右半边贴右
    const side = event.clientX < window.innerWidth / 2 ? "left" : "right";
    applySide(side);
    // 顶部位置跟着走，限制在视口内
    const top = Math.max(0, Math.min(window.innerHeight - 120, event.clientY - 20));
    panelEl.style.top = `${top}px`;
    panelEl.style.bottom = "auto";
  }

  function onDragEnd() {
    document.removeEventListener("mousemove", onDragMove);
    if (dragState && !dragState.moved) {
      // 没拖动就是普通点击，不做事
    }
    dragState = null;
  }

  /** 把侧栏挪到左侧或右侧，正文让出的边也一起换过去。 */
  function applySide(side) {
    if (!panelEl) return;
    document.body.classList.remove("html-anno-panelled-left", "html-anno-panelled");
    panelEl.classList.remove("html-anno-side-left");
    if (side === "left") {
      panelEl.classList.add("html-anno-side-left");
      document.body.classList.add("html-anno-panelled-left");
    } else {
      panelEl.style.top = "";
      panelEl.style.bottom = "0";
      document.body.classList.add("html-anno-panelled");
    }
  }

  /**
   * 展开侧栏。
   * keepEditing = true 时不重绘列表——否则会把正在输入的新批注卡片冲掉。
   */
  function openPanel(keepEditing) {
    if (!panelEl) return;
    panelEl.classList.add("html-anno-open");
    document.body.classList.add("html-anno-panelled");
    if (handleEl) handleEl.classList.remove("html-anno-handle-show");
    if (!keepEditing) renderList();
    styleSaveButton();
    scheduleConnectors();
  }

  function closePanel() {
    if (!panelEl) return;
    panelEl.classList.remove("html-anno-open");
    document.body.classList.remove("html-anno-panelled");
    removeConnectors();
    if (handleEl) {
      handleEl.textContent = handleLabel();
      handleEl.classList.add("html-anno-handle-show");
    }
  }

  function renderList() {
    if (!panelEl || !listEl) return;
    try {
      renderListInner();
    } catch (err) {
      // 渲染出错不能把整个列表变空，至少把错误说出来
      console.error("[html-anno] 侧栏渲染失败", err);
      listEl.textContent = t("listError", err && err.message ? err.message : String(err));
    }
  }

  function renderListInner() {
    // 侧栏里正在编辑（新建/编辑/回复）时不重绘，否则用户的输入会被冲掉
    if (listEl && listEl.querySelector(".html-anno-editor:focus")) return;

    const shown = annotations.filter((a) => {
      if (filterStatus === "all") return true;
      return (a.status || "open") === filterStatus;
    });
    // 标题与写进文件的 <h2>批注（N）</h2> 保持一致；筛选中时显示「已筛选/总数」
    const titleEl = panelEl.querySelector(".html-anno-title");
    if (titleEl) {
      titleEl.textContent = filterStatus === "all"
        ? t("panelTitleCount", annotations.length)
        : t("panelTitleFiltered", shown.length, annotations.length);
    }

    if (!annotations.length) {
      listEl.innerHTML = `
        <div class="html-anno-empty">${t("emptyHint")}</div>`;
      return;
    }

    listEl.innerHTML = "";
    if (!shown.length && annotations.length) {
      const empty = document.createElement("div");
      empty.className = "html-anno-empty";
      empty.textContent = filterStatus === "open" ? t("emptyOpen") : t("emptyResolved");
      listEl.appendChild(empty);
      styleSaveButton();
      return;
    }
    for (const anno of shown) {
      const mark = marks.get(anno.id) || { stale: true };
      const card = document.createElement("div");
      card.className = "html-anno-card";
      if (anno.id === activeId) card.classList.add("html-anno-card--active");
      if (mark.stale) card.classList.add("html-anno-card--stale");
      card.dataset.id = anno.id;

      const time = formatTime(anno.createdAt);
      const color = anno.color || "yellow";
      const resolvedStatus = anno.status === "resolved";
      card.classList.add(`html-anno-card--${color}`);
      if (resolvedStatus) card.classList.add("html-anno-card--resolved");
      if (mark.quality === "fuzzy") card.classList.add("html-anno-card--fuzzy");

      const statusTag = mark.stale
        ? `<span class="html-anno-tag html-anno-tag--stale">${t("tagStale")}</span>`
        : mark.quality === "fuzzy"
          ? `<span class="html-anno-tag html-anno-tag--fuzzy">${t("tagFuzzy")}</span>`
          : "";

      card.innerHTML = `
        <div class="html-anno-quote"></div>
        <div class="html-anno-body"><span class="html-anno-num"></span></div>
        <div class="html-anno-replies"></div>
        <div class="html-anno-meta">
          <div class="html-anno-meta-line">
            <span class="html-anno-author"></span>
            <span class="html-anno-time"></span>
            ${statusTag}
          </div>
          <span class="html-anno-ops">
            ${mark.stale ? `<button type="button" class="html-anno-op html-anno-locate" title="${t("opLocateTitle")}">${t("opLocate")}</button>` : ""}
            <button type="button" class="html-anno-op html-anno-reply" title="${t('opReplyTitle')}">${t('opReply')}</button>
            <button type="button" class="html-anno-op html-anno-toggle" title="${t('opResolveTitle')}"></button>
            <button type="button" class="html-anno-op html-anno-edit" title="${t('opEditTitle')}">${t('opEdit')}</button>
            <button type="button" class="html-anno-op html-anno-del" title="${t('opDeleteTitle')}">${t('opDelete')}</button>
          </span>
        </div>
      `;
      card.querySelector(".html-anno-toggle").textContent = t(resolvedStatus ? "opReopen" : "opResolve");
      renderReplies(card, anno, resolvedStatus);
      // 批注内容用 textContent 赋值，绝不拼 HTML
      card.querySelector(".html-anno-quote").textContent = anchorKind(anno.anchor) === "element"
        ? elementLabel(anno.anchor)
        : anno.anchor.quote || "";
      // 编号按创建顺序，和写进文件时一致（文件里也是 sortedAnnotations 的顺序）
      card.querySelector(".html-anno-num").textContent = String(
        annotations.findIndex((a) => a.id === anno.id) + 1,
      );
      card.querySelector(".html-anno-body").appendChild(document.createTextNode(anno.body));
      card.querySelector(".html-anno-time").textContent = time;
      const authorEl = card.querySelector(".html-anno-author");
      authorEl.textContent = anno.author || "";
      // 没署名时隐藏这个 span，但仍留在 DOM 里（便于外部读取/调试）
      authorEl.style.visibility = anno.author ? "" : "hidden";

      card.addEventListener("click", (event) => {
        if (event.target.closest(".html-anno-del")) return;
        jumpTo(anno.id);
      });
      card.querySelector(".html-anno-del").addEventListener("click", (event) => {
        event.stopPropagation();
        removeAnnotation(anno.id);
      });
      card.querySelector(".html-anno-edit").addEventListener("click", (event) => {
        event.stopPropagation();
        startEdit(anno.id, card);
      });
      card.querySelector(".html-anno-toggle").addEventListener("click", (event) => {
        event.stopPropagation();
        anno.status = anno.status === "resolved" ? "open" : "resolved";
        anno.updatedAt = new Date().toISOString();
        hasDraft = true;
        syncDraft();
        renderList();
      });
      card.querySelector(".html-anno-reply").addEventListener("click", (event) => {
        event.stopPropagation();
        startReply(anno.id, card);
      });
      const locateBtn = card.querySelector(".html-anno-locate");
      if (locateBtn) {
        locateBtn.addEventListener("click", (event) => {
          event.stopPropagation();
          startRelocate(anno.id);
        });
      }

      listEl.appendChild(card);
    }
    styleSaveButton();
    scheduleConnectors();
  }

  /** 把全部批注导出成 Markdown，方便贴到聊天/邮件里。 */
  async function copyAsMarkdown() {
    if (!annotations.length) {
      toast(t("toastNoAnnotations"));
      return;
    }
    const lines = [t("mdTitle", annotations.length), ""];
    annotations.forEach((anno, i) => {
      const quote = anchorKind(anno.anchor) === "element"
        ? elementLabel(anno.anchor)
        : `「${anchorQuote(anno.anchor)}」`;
      const status = t(anno.status === "resolved" ? "mdResolved" : "mdOpen");
      const meta = [anno.author || t("mdAnonymous"), formatTime(anno.createdAt), status].filter(Boolean).join(" · ");
      lines.push(`${i + 1}. **${quote}**`);
      lines.push(`   ${anno.body}`);
      lines.push(`   —— ${meta}`);
      for (const reply of Array.isArray(anno.replies) ? anno.replies : []) {
        lines.push(`   > ${reply.body}`);
        lines.push(`   > —— ${reply.author || t("mdAnonymous")} · ${formatTime(reply.createdAt)}`);
      }
      lines.push("");
    });
    const text = lines.join(String.fromCharCode(10));
    try {
      await navigator.clipboard.writeText(text);
      toast(t("toastCopied"));
    } catch (err) {
      // 剪贴板权限被拒时退回「选中 + 复制」
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.cssText = "position:fixed;left:-9999px";
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
        toast(t("toastCopied"));
      } catch (e) {
        toast(t("toastCopyFailed"));
      }
      ta.remove();
    }
  }

  /** 取批注的引用原文（截断到 60 字）。 */
  function anchorQuote(anchor) {
    return String((anchor && anchor.quote) || "").replace(/\s+/g, " ").trim().slice(0, 60);
  }

  /** 渲染已有回复（缩进显示在正文下方）。 */
  function renderReplies(card, anno, hideWhenResolved) {
    const box = card.querySelector(".html-anno-replies");
    if (!box) return;
    // 用户正在写回复时不要清空
    if (box.querySelector(".html-anno-reply-editor")) return;
    const list = Array.isArray(anno.replies) ? anno.replies : [];
    box.innerHTML = "";
    if (!list.length) {
      box.style.display = "none";
      return;
    }
    box.style.display = "";
    for (const reply of list) {
      const item = document.createElement("div");
      item.className = "html-anno-reply-item";

      const head = document.createElement("div");
      head.className = "html-anno-reply-head";
      const who = document.createElement("span");
      who.className = "html-anno-author";
      who.textContent = reply.author || "未署名";
      const when = document.createElement("span");
      when.className = "html-anno-time";
      when.textContent = formatTime(reply.createdAt);
      head.appendChild(who);
      head.appendChild(when);

      const text = document.createElement("div");
      text.className = "html-anno-reply-body";
      text.textContent = reply.body || "";

      item.appendChild(head);
      item.appendChild(text);
      box.appendChild(item);
    }
    void hideWhenResolved;
  }

  /** 在卡片里展开回复输入框。 */
  function startReply(annoId, card) {
    const anno = annotations.find((a) => a.id === annoId);
    if (!anno || card.querySelector(".html-anno-reply-editor")) return;
    if (!Array.isArray(anno.replies)) anno.replies = [];

    const editor = document.createElement("textarea");
    editor.className = "html-anno-editor html-anno-reply-editor";
    editor.placeholder = t("editorReplyPlaceholder");
    const actions = document.createElement("div");
    actions.className = "html-anno-editor-actions";
    actions.innerHTML = `
      <button type="button" class="html-anno-btn" data-act="cancel">${t("btnCancel")}</button>
      <button type="button" class="html-anno-btn html-anno-btn--primary" data-act="ok">${t("opReply")}</button>
    `;
    const box = card.querySelector(".html-anno-replies");
    box.appendChild(editor);
    box.appendChild(actions);
    box.style.display = "";   // 必须在插入之后展开，否则空盒子也没有高度
    editor.focus();

    const finish = (save) => {
      if (save) {
        const body = editor.value.trim();
        if (body) {
          anno.replies.push({
            id: uid(),
            author: readAuthor(),
            body,
            createdAt: new Date().toISOString(),
          });
          anno.updatedAt = new Date().toISOString();
          hasDraft = true;
          syncDraft();
        }
      }
      renderList();
    };

    actions.querySelector('[data-act="ok"]').addEventListener("click", (e) => {
      e.stopPropagation();
      finish(true);
    });
    actions.querySelector('[data-act="cancel"]').addEventListener("click", (e) => {
      e.stopPropagation();
      finish(false);
    });
    editor.addEventListener("click", (e) => e.stopPropagation());
    editor.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        finish(true);
      }
      if (e.key === "Escape") {
        e.preventDefault();
        finish(false);
      }
    });
  }

  /** 定位失败的批注：让用户手动指一下新位置。 */
  function startRelocate(annoId) {
    const anno = annotations.find((a) => a.id === annoId);
    if (!anno) return;
    closePanel();
    toast(t("toastPickText"));

    const onMouseUp = () => {
      document.removeEventListener("mouseup", onMouseUp, true);
      setTimeout(() => {
        const sel = window.getSelection();
        if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
          toast(t("toastNoSelection"));
          openPanel();
          return;
        }
        const fresh = window.__htmlAnnoAnchor.buildAnchorFromSelection(sel);
        sel.removeAllRanges();
        if (!fresh) {
          toast(t("toastTextNotAllowed"));
          openPanel();
          return;
        }
        // 保留批注原有信息，只换锚点
        anno.anchor = fresh;
        anno.updatedAt = new Date().toISOString();
        hasDraft = true;
        syncDraft();
        reanchor();
        openPanel();
        toast(t("toastRelocated"));
      }, 60);
    };
    document.addEventListener("mouseup", onMouseUp, true);
  }

  /** 有未保存草稿时，把「保存到文件」按钮标出来，提醒用户还没落盘。 */
  function styleSaveButton() {
    if (!panelEl) return;
    const btn = panelEl.querySelector('[data-act="save"]');
    if (!btn) return;
    if (hasDraft) {
      btn.textContent = "保存到文件 •";
      btn.title = "有未保存的批注，点这里写回 HTML";
      btn.classList.add("html-anno-btn--dirty");
    } else {
      btn.textContent = "保存到文件";
      btn.title = "";
      btn.classList.remove("html-anno-btn--dirty");
    }
  }

  function formatTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  /* -------------------------------------------------------------- 跳转正文 */

  /** 点批注卡片 → 滚到正文对应位置并闪烁高亮。 */
  function jumpTo(annoId) {
    activeId = annoId;
    setActiveClass(annoId);
    renderList();

    const mark = marks.get(annoId);
    const anno = annotations.find((a) => a.id === annoId);
    // 元素批注：滚到元素本身（元素可能已被页面替换，重新解析一次更稳）
    if (mark && mark.element && !document.contains(mark.element) && anno) {
      const el = window.__htmlAnnoElement.resolve(anno.anchor);
      if (el) mark.element = el;
    }
    if (mark && mark.element) {
      setActiveElement(mark.element);
      const rect = mark.element.getBoundingClientRect();
      const target = window.scrollY + rect.top - window.innerHeight / 2 + rect.height / 2;
      window.scrollTo({ top: Math.max(0, target), behavior: "smooth" });
      return;
    }
    if (!mark || !mark.range) {
      toast(t("toastAnchorLost"));
      return;
    }

    const rect = mark.range.getBoundingClientRect();
    const target = window.scrollY + rect.top - window.innerHeight / 2;
    window.scrollTo({ top: Math.max(0, target), behavior: "smooth" });
  }

  /** 元素批注的激活态：角标变深色，元素框变实线。 */
  function setActiveElement(el) {
    for (const node of Array.from(document.querySelectorAll(".html-anno-el--active"))) {
      node.classList.remove("html-anno-el--active");
    }
    for (const badge of Array.from(document.querySelectorAll(".html-anno-el-badge--active"))) {
      badge.classList.remove("html-anno-el-badge--active");
    }
    if (!el) return;
    el.classList.add("html-anno-el--active");
    const badge = el.querySelector(":scope > .html-anno-el-badge");
    if (badge) badge.classList.add("html-anno-el-badge--active");
  }

  function setActiveClass(annoId) {
    setActiveElement(null);
    for (const span of Array.from(document.querySelectorAll(`.${ACTIVE_CLASS}`))) {
      span.classList.remove(ACTIVE_CLASS);
    }
    if (!annoId) return;
    for (const span of Array.from(document.querySelectorAll(`.${HIGHLIGHT_CLASS}`))) {
      if (span.dataset.annoId === annoId) span.classList.add(ACTIVE_CLASS);
    }
  }

  /* ---------------------------------------------------------------- 选区 */

  function onSelectionChange() {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed) {
      hideTooltip();
      return;
    }
    const text = String(selection.toString() || "").trim();
    if (!text) {
      hideTooltip();
      return;
    }
    // 正在侧栏里操作时不弹工具条
    const anchorNode = selection.anchorNode;
    if (anchorNode && anchorNode.parentElement && anchorNode.parentElement.closest("#html-anno-root")) {
      hideTooltip();
      return;
    }

    const rect = selection.getRangeAt(0).getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) {
      hideTooltip();
      return;
    }
    pendingSelection = selection.getRangeAt(0).cloneRange();
    showTooltip(rect);
  }

  function onDocumentMouseDown(event) {
    if (tooltipEl && !tooltipEl.contains(event.target)) hideTooltip();
  }

  function onKeyDown(event) {
    if (event.key === "Escape") {
      hideTooltip();
      closePanel();
    }
  }

  /* --------------------------------------------------------------- 工具条 */

  function buildTooltip() {
    tooltipEl = document.createElement("div");
    tooltipEl.id = "html-anno-tooltip";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = "批注";
    btn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      startNewAnnotation();
    });
    tooltipEl.appendChild(btn);
    document.documentElement.appendChild(tooltipEl);
  }

  function showTooltip(rect) {
    if (!tooltipEl) return;
    tooltipEl.classList.add("html-anno-show");
    const top = window.scrollY + rect.top - tooltipEl.offsetHeight - 8;
    const left = window.scrollX + rect.left + rect.width / 2 - tooltipEl.offsetWidth / 2;
    tooltipEl.style.top = `${Math.max(4, top)}px`;
    tooltipEl.style.left = `${Math.max(4, left)}px`;
  }

  function hideTooltip() {
    if (tooltipEl) tooltipEl.classList.remove("html-anno-show");
  }

  /* -------------------------------------------------------------- 元素拾取 */

  /**
   * 元素拾取模式：鼠标移到哪就把哪个元素框出来，点一下给它加批注。
   *
   * 为什么不让用户直接选中元素：鼠标拖动选中的是文字，选中整块要拖到边界外，
   * 很反直觉。拾取模式用悬停预览，点哪算哪，跟 DevTools 的选择器一致。
   */
  let picking = false;
  let pickBtn = null;
  let hoverBox = null;
  let hoverEl = null;
  /** 拾取时点中的元素，用于提交时重建干净锚点 */
  let pickTargetEl = null;

  function toggleElementPicker(btn) {
    picking = !picking;
    pickBtn = btn || pickBtn;
    if (pickBtn) pickBtn.classList.toggle("html-anno-btn--pick-on", picking);
    document.documentElement.classList.toggle("html-anno-picking", picking);

    if (picking) {
      hideTooltip();
      pendingSelection = null;
      // 进入拾取时收起选区工具条并清掉选区，防止误触文字批注
      window.getSelection().removeAllRanges();
      ensureHoverBox();
      document.addEventListener("mousemove", onPickMove, true);
      document.addEventListener("click", onPickClick, true);
      toast(t("toastPickMode"));
    } else {
      stopPicking();
    }
  }

  function stopPicking() {
    picking = false;
    if (pickBtn) pickBtn.classList.remove("html-anno-btn--pick-on");
    document.documentElement.classList.remove("html-anno-picking");
    if (hoverBox) hoverBox.style.display = "none";
    hoverEl = null;
    document.removeEventListener("mousemove", onPickMove, true);
    document.removeEventListener("click", onPickClick, true);
  }

  function ensureHoverBox() {
    if (hoverBox) return;
    hoverBox = document.createElement("div");
    hoverBox.id = "html-anno-hoverbox";
    document.documentElement.appendChild(hoverBox);
  }

  function onPickMove(event) {
    if (!picking) return;
    const el = document.elementFromPoint(event.clientX, event.clientY);
    if (!el || !window.__htmlAnnoElement.isPickable(el)) {
      if (hoverBox) hoverBox.style.display = "none";
      hoverEl = null;
      return;
    }
    hoverEl = el;
    const rect = el.getBoundingClientRect();
    hoverBox.style.display = "block";
    hoverBox.style.top = `${rect.top + window.scrollY}px`;
    hoverBox.style.left = `${rect.left + window.scrollX}px`;
    hoverBox.style.width = `${rect.width}px`;
    hoverBox.style.height = `${rect.height}px`;
  }

  /**
   * 从点击目标往外找「最具体」的可批注元素。
   *
   * 点击落在内层 span（比如刚画的高亮）时，批注人想表达的通常是外层那一块，
   * 所以往上找到第一个有明显尺寸、又比父元素小的节点就停下。
   */
  function pickSmallest(start) {
    if (!start || !window.__htmlAnnoElement) return null;
    const api = window.__htmlAnnoElement;
    if (!api.isPickable(start)) return null;

    let best = start;
    let node = start.parentElement;
    let depth = 0;
    while (node && depth < 6) {
      if (!api.isPickable(node)) break;
      const a = best.getBoundingClientRect();
      const b = node.getBoundingClientRect();
      // 父元素明显更大才继续往上，否则就是同一块
      if (b.width * b.height > a.width * a.height * 1.6) {
        best = node;
        depth += 1;
        node = node.parentElement;
        continue;
      }
      break;
    }
    void depth;
    return best;
  }

  function onPickClick(event) {
    if (!picking) return;
    // 拾取状态下，用户点到的常常是刚画上的高亮 span 或角标——
    // 它们属于插件自己，要从这里爬回真正的目标元素
    let source = event.target;
    while (source && window.__htmlAnnoElement.isOwnNode(source)) {
      source = source.parentElement;
    }
    const el = pickSmallest(source);
    if (!el) return;
    event.preventDefault();
    event.stopPropagation();

    const anchor = window.__htmlAnnoElement.buildAnchor(el);
    pickTargetEl = el;
    if (!anchor) {
      toast(t("toastElementNotAllowed"));
      return;
    }
    toggleElementPicker();   // 退出拾取
    openPanel(true);         // 保住即将插入的编辑卡片

    // 立刻把批注挂到元素上，用户能马上看到"点中就是它"。
    // 注意：不能复用拾取状态下生成的 anchor——那时的 DOM 带着
    // html-anno-picking，选择器会失效。这里用干净状态重新生成一次。
    markElement(el, "__pending__", annotations.length + 1, "exact", pendingColor);
    insertEditingCard(window.__htmlAnnoElement.buildAnchor(el) || anchor);
  }

  /* -------------------------------------------------------------- 连线指示 */

  /**
   * 从正文的批注标记画一条细线到侧栏卡片，一眼看出哪条批注对哪段文字。
   *
   * 用 SVG 覆盖层实现，不改动文档结构；滚动或窗口变化时重画。
   */
  function drawConnectors() {
    removeConnectors();
    if (!panelEl || !panelEl.classList.contains("html-anno-open")) return;
    if (!listEl) return;

    const panelRect = panelEl.getBoundingClientRect();
    const onLeft = panelEl.classList.contains("html-anno-side-left");
    const anchorX = onLeft ? panelRect.right : panelRect.left;
    if (anchorX <= 0 || anchorX >= window.innerWidth) return;

    const frag = document.createDocumentFragment();
    let drew = 0;

    for (const card of Array.from(listEl.querySelectorAll(".html-anno-card"))) {
      const id = card.dataset.id;
      if (!id) continue;
      const target =
        document.querySelector(`.html-anno-hl[data-anno-id="${id}"]`) ||
        document.querySelector(`.html-anno-el[data-anno-for="${id}"]`);
      if (!target) continue;

      const tr = target.getBoundingClientRect();
      const cr = card.getBoundingClientRect();
      if (tr.bottom < 0 || tr.top > window.innerHeight) continue;
      if (cr.bottom < 0 || cr.top > window.innerHeight) continue;

      const fromY = tr.top + tr.height / 2;
      const toY = cr.top + 14;
      const fromX = onLeft ? tr.left : tr.right;
      const cx = (fromX + anchorX) / 2;

      const path = document.createElementNS(SVG_NS, "path");
      path.setAttribute("d", `M ${fromX} ${fromY} C ${cx} ${fromY}, ${cx} ${toY}, ${anchorX} ${toY}`);
      path.setAttribute("class", "html-anno-connector");
      path.setAttribute("data-anno-id", id);

      const dot = document.createElementNS(SVG_NS, "circle");
      dot.setAttribute("cx", String(fromX));
      dot.setAttribute("cy", String(fromY));
      dot.setAttribute("r", "2.5");
      dot.setAttribute("class", "html-anno-connector-dot");

      frag.appendChild(path);
      frag.appendChild(dot);
      drew += 1;
    }

    if (!drew) return;
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.id = CONNECTOR_ID;
    svg.setAttribute("aria-hidden", "true");
    svg.appendChild(frag);
    document.documentElement.appendChild(svg);
  }

  function removeConnectors() {
    for (const old of Array.from(document.querySelectorAll("#" + CONNECTOR_ID))) old.remove();
  }

  let connectorTimer = 0;
  function scheduleConnectors() {
    clearTimeout(connectorTimer);
    connectorTimer = setTimeout(() => {
      try {
        drawConnectors();
      } catch (err) {
        /* 连线只是辅助，画不出来不影响批注 */
      }
    }, 60);
  }

  /* ---------------------------------------------------------------- 颜色 */

  /** 四种颜色：黄（一般）、红（必须改）、绿（已确认）、蓝（疑问） */
  const ANNO_COLORS = [
    { key: "yellow", labelKey: "colorYellow" },
    { key: "red", labelKey: "colorRed" },
    { key: "green", labelKey: "colorGreen" },
    { key: "blue", labelKey: "colorBlue" },
  ];
  const COLOR_KEY = "html-anno-color";
  let pendingColor = readColor();
  /** 正在编辑的文字批注的锚点，用于切换颜色时实时预览 */
  let pendingTextAnchor = null;
  /** 侧栏筛选：all / open / resolved */
  let filterStatus = "all";

  function readColor() {
    try {
      const v = localStorage.getItem(COLOR_KEY);
      return ANNO_COLORS.some((c) => c.key === v) ? v : "yellow";
    } catch (err) {
      return "yellow";
    }
  }

  function writeColor(v) {
    try {
      localStorage.setItem(COLOR_KEY, v);
    } catch (err) {}
  }

  /* ---------------------------------------------------------------- 署名 */

  const AUTHOR_KEY = "html-anno-author";

  /** 读默认署名。只是一个输入偏好，所以放 localStorage。 */
  function readAuthor() {
    try {
      return localStorage.getItem(AUTHOR_KEY) || "";
    } catch (err) {
      return "";
    }
  }

  function writeAuthor(value) {
    try {
      const text = String(value || "").trim();
      if (text) localStorage.setItem(AUTHOR_KEY, text);
      else localStorage.removeItem(AUTHOR_KEY);
    } catch (err) {}
  }

  /* ---------------------------------------------------------------- 新增 */

  function startNewAnnotation() {
    if (picking) {
      toast(t("toastPicking"));
      return;
    }
    // 选完文字后点工具条，浏览器已经把选区清掉了，
    // 所以必须用 mouseup 时存下的 pendingSelection
    const range = pendingSelection
      ? pendingSelection.cloneRange()
      : (window.getSelection().rangeCount ? window.getSelection().getRangeAt(0).cloneRange() : null);
    if (!range || range.collapsed) {
      toast(t("toastSelectFirst"));
      return;
    }

    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    const anchor = window.__htmlAnnoAnchor.buildAnchorFromSelection(selection);
    hideTooltip();
    selection.removeAllRanges();
    pendingSelection = null;

    if (!anchor) {
      toast(t("toastBodyOnly"));
      return;
    }

    openPanel(true);
    pendingTextAnchor = anchor;
    insertEditingCard(anchor);
    // editor.focus() 会抹掉选区高亮，等它执行完再补上我们自己的预览。
    // 用锚点重新解析而不是留着 Range——highlightRange 会拆分文本节点，Range 会塌。
    requestAnimationFrame(() => renderPendingTextHighlight());
  }

  /** 预览文字批注：用当前颜色在正文里临时高亮一下。 */
  function renderPendingTextHighlight() {
    clearPendingTextHighlight();
    if (!pendingTextAnchor) return;
    let range = null;
    try {
      range = window.__htmlAnnoAnchor.resolveAnchor(pendingTextAnchor);
    } catch (err) {
      range = null;
    }
    if (!range) return;
    try {
      const before = new Set(document.querySelectorAll(".html-anno-hl"));
      highlightRange(range, "__pending__", "exact", pendingColor);
      for (const sp of document.querySelectorAll(".html-anno-hl")) {
        if (!before.has(sp)) {
          sp.classList.add("html-anno-hl--preview");
          sp.dataset.annoId = "__pending__";
        }
      }
    } catch (err) {
      /* 预览失败不影响批注本身 */
    }
  }

  function clearPendingTextHighlight() {
    for (const span of Array.from(document.querySelectorAll('.html-anno-hl[data-anno-id="__pending__"]'))) {
      const parent = span.parentNode;
      if (!parent) continue;
      while (span.firstChild) parent.insertBefore(span.firstChild, span);
      parent.removeChild(span);
    }
  }

  /** 在列表顶部插入一个待填写卡片。 */
  /** 编辑中的批注还没入库，先把预览高亮换成当前选的颜色。 */
  function applyPendingColor() {
    for (const el of Array.from(document.querySelectorAll('[data-anno-for="__pending__"]'))) {
      for (const c of ANNO_COLORS) el.classList.remove(`html-anno-el--${c.key}`);
      if (pendingColor !== "yellow") el.classList.add(`html-anno-el--${pendingColor}`);
    }
    // 文字批注的预览高亮按新颜色重画
    if (pendingTextAnchor) renderPendingTextHighlight();
  }

  function insertEditingCard(anchor) {
    const card = document.createElement("div");
    card.className = "html-anno-card html-anno-card--active";
    card.innerHTML = `
      <div class="html-anno-quote"></div>
      <textarea class="html-anno-editor" placeholder="${t('editorNewPlaceholder')}"></textarea>
      <div class="html-anno-colors">
        ${ANNO_COLORS.map((c) => `
          <button type="button" class="html-anno-color${c.key === pendingColor ? " html-anno-color--on" : ""}"
                  data-color="${c.key}" title="${t(c.labelKey)}"></button>
        `).join("")}
      </div>
      <div class="html-anno-editor-actions">
        <button type="button" class="html-anno-btn" data-act="cancel">${t("btnCancel")}</button>
        <button type="button" class="html-anno-btn html-anno-btn--primary" data-act="ok">${t("btnConfirm")}</button>
      </div>
    `;
    for (const btn of Array.from(card.querySelectorAll(".html-anno-color"))) {
      // 点颜色按钮不能把焦点从编辑器抢走，否则浏览器会重置选区、重绘布局
      btn.addEventListener("mousedown", (event) => event.preventDefault());
      btn.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        pendingColor = btn.dataset.color;
        for (const b of Array.from(card.querySelectorAll(".html-anno-color"))) {
          b.classList.toggle("html-anno-color--on", b === btn);
        }
        // 立即预览：正文里的高亮/虚线框换成新颜色
        applyPendingColor();
      });
    }
    card.querySelector(".html-anno-quote").textContent = anchorKind(anchor) === "element"
      ? elementLabel(anchor)
      : anchor.quote || "";
    listEl.insertBefore(card, listEl.firstChild);

    const editor = card.querySelector(".html-anno-editor");
    editor.focus();

    const submit = () => {
      const body = editor.value.trim();
      if (!body) {
        card.remove();
        renderList();
        return;
      }
      const now = new Date().toISOString();
      const id = uid();

      // 先把新批注画出来（此时 DOM 里可能有其他高亮，序号已漂移），
      // 再统一重算所有锚点，保证写进文件的是「干净 DOM」下的序号。
      // 元素锚点要在「拾取状态已退出、DOM 已回稳」之后再生成，
      // 否则选择器里会混进 html-anno-picking / html-anno-panelled 这类运行时类
      const finalAnchor = anchor.kind === "element" ? refreshElementAnchor(anchor) : anchor;

      annotations.push({
        id,
        body,
        author: readAuthor(),
        color: pendingColor,
        status: "open",
        createdAt: now,
        updatedAt: "",
        replies: [],
        anchor: finalAnchor,
      });
      card.remove();
      clearPendingTextHighlight();
      pendingTextAnchor = null;
      reanchor();
      rebaseAnchors();
      hasDraft = true;
      syncDraft();
      toast(t("toastAdded"));
    };

    card.querySelector('[data-act="ok"]').addEventListener("click", submit);
    card.querySelector('[data-act="cancel"]').addEventListener("click", () => {
      clearPendingTextHighlight();
      pendingTextAnchor = null;
      card.remove();
      renderList();
    });
    editor.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        submit();
      }
      if (event.key === "Escape") {
        event.preventDefault();
        card.remove();
        renderList();
      }
    });
  }

  /**
   * 把所有批注的锚点按当前「去掉高亮后」的节点序号重算一遍。
   *
   * 为什么需要：锚点里的 startNode 是相对于「干净 DOM」的序号。
   * 用户在已经带着高亮的页面里继续加批注时，DOM 里的文本节点已经被切碎，
   * 新锚点拿到的是碎片的序号；直接存进文件，下次打开就会错位。
   * 这里统一按去掉高亮后的快照重算，保证写盘时所有锚点同一坐标系。
   */
  function rebaseAnchors() {
    // 临时记下每条批注当前的 Range
    const current = [];
    for (const anno of annotations) {
      const mark = marks.get(anno.id);
      if (mark && mark.range) current.push({ anno, range: mark.range });
    }
    if (!current.length) return;

    // 去掉高亮，让 DOM 回到相对干净的状态
    clearHighlights();

    const textNodes = window.__htmlAnnoAnchor.collectTextNodes();
    const indexOf = new Map();
    textNodes.forEach((entry, i) => indexOf.set(entry.node, i));

    for (const { anno, range } of current) {
      // 拆高亮后 Range 已失效，按原文重新找位置
      const fresh = window.__htmlAnnoAnchor.resolveAnchor(anno.anchor, textNodes);
      if (!fresh) continue;
      const startNode = indexOf.get(fresh.startContainer);
      if (startNode === undefined) continue;
      anno.anchor.startNode = startNode;
      anno.anchor.startOffset = fresh.startOffset;
      const endNode = indexOf.get(fresh.endContainer);
      if (endNode !== undefined) {
        anno.anchor.spanCount = Math.max(1, endNode - startNode + 1);
      }
    }

    // 重建索引后重新画高亮。
    // 元素批注不参与序号重算，但必须在这里补画回来——
    // 上面的 clearHighlights() 已经把它们的虚线框一起清掉了。
    marks = new Map();
    const snap = window.__htmlAnnoAnchor.collectTextNodes();
    const textResolved = [];
    const elResolved = [];
    for (let i = 0; i < annotations.length; i++) {
      const anno = annotations[i];
      if (anchorKind(anno.anchor) === "element") {
        const detail = window.__htmlAnnoElement.resolveDetailed(anno.anchor);
        const el = detail.el;
        marks.set(anno.id, { range: null, element: el, quality: detail.quality, stale: !el });
        if (el) {
          elResolved.push({ id: anno.id, element: el, num: i + 1, quality: detail.quality, color: anno.color });
        }
      } else {
        const detail = window.__htmlAnnoAnchor.resolveAnchorDetailed(anno.anchor, snap);
        const r = detail.range;
        marks.set(anno.id, { range: r, element: null, quality: detail.quality, stale: !r });
        if (r) textResolved.push({ id: anno.id, range: r, quality: detail.quality, color: anno.color });
      }
    }
    for (const item of textResolved) {
      try {
        highlightRange(item.range, item.id, item.quality, item.color);
      } catch (err) {
        console.warn("[html-anno] 重算后高亮失败", item.id, err);
        marks.set(item.id, { range: null, element: null, quality: null, stale: true });
      }
    }
    for (const item of elResolved) {
      try {
        markElement(item.element, item.id, item.num, item.quality, item.color);
      } catch (err) {
        console.warn("[html-anno] 重算后元素批注失败", item.id, err);
        marks.set(item.id, { range: null, element: null, quality: null, stale: true });
      }
    }
    renderList();
  }

  /** 判断锚点类型，老数据没有 kind 字段时按文字锚点处理。 */
  function anchorKind(anchor) {
    return anchor && anchor.kind === "element" ? "element" : "text";
  }

  /**
   * 取元素的「干净文字」：忽略插件注入的高亮包裹层。
   *
   * 直接读 textContent 会把高亮 span 里的字也算进去，看起来没问题；
   * 但重建锚点前后若高亮状态不同，文字指纹就会漂移，匹配随之失败。
   */
  function cleanElementText(el) {
    const clone = el.cloneNode(true);
    for (const bad of Array.from(clone.querySelectorAll(".html-anno-hl, .html-anno-el-badge"))) {
      bad.remove();
    }
    return (clone.textContent || "").replace(/\s+/g, " ").trim();
  }

  /** 元素批注在侧栏里用什么当引用：标签名 + 元素文字。 */
  function elementLabel(anchor) {
    const tag = anchor.tag ? "<" + anchor.tag + ">" : "<元素>";
    const text = String(anchor.text || "").replace(/\s+/g, " ").trim().slice(0, 40);
    return text ? tag + " " + text : tag;
  }

  /**
   * 重新生成元素锚点。
   *
   * 拾取时页面带着 html-anno-picking 等运行时类，直接取 CSS 路径会把它们写进去；
   * 这里按文字指纹重新定位一次，拿到干净的路径。
   */
  function refreshElementAnchor(oldAnchor) {
    try {
      const el = pickTargetEl || window.__htmlAnnoElement.resolve(oldAnchor);
      if (!el) return oldAnchor;
      const fresh = window.__htmlAnnoElement.buildAnchor(el);
      if (!fresh) return oldAnchor;
      // 文字指纹用去掉高亮后的文字，避免因高亮状态不同而漂移
      fresh.text = cleanElementText(el).slice(0, 120) || fresh.text;
      return fresh;
    } catch (err) {
      return oldAnchor;
    }
  }

  /* ---------------------------------------------------------------- 编辑 */

  /** 侧栏内就地编辑批注内容。 */
  function startEdit(annoId, card) {
    const anno = annotations.find((a) => a.id === annoId);
    if (!anno || card.querySelector(".html-anno-editor")) return;

    const bodyEl = card.querySelector(".html-anno-body");
    const original = anno.body;
    bodyEl.style.display = "none";

    const editor = document.createElement("textarea");
    editor.className = "html-anno-editor";
    editor.value = original;
    const actions = document.createElement("div");
    actions.className = "html-anno-editor-actions";
    actions.innerHTML = `
      <button type="button" class="html-anno-btn" data-act="cancel">取消</button>
      <button type="button" class="html-anno-btn html-anno-btn--primary" data-act="ok">保存</button>
    `;
    card.insertBefore(actions, bodyEl.nextSibling);
    card.insertBefore(editor, actions);
    editor.focus();
    editor.setSelectionRange(editor.value.length, editor.value.length);

    const finish = (save) => {
      if (save) {
        const next = editor.value.trim();
        if (next && next !== original) {
          anno.body = next;
          anno.updatedAt = new Date().toISOString();
          hasDraft = true;
          syncDraft();
        }
      }
      editor.remove();
      actions.remove();
      bodyEl.style.display = "";
      renderList();
    };

    actions.querySelector('[data-act="ok"]').addEventListener("click", (event) => {
      event.stopPropagation();
      finish(true);
    });
    actions.querySelector('[data-act="cancel"]').addEventListener("click", (event) => {
      event.stopPropagation();
      finish(false);
    });
    editor.addEventListener("click", (event) => event.stopPropagation());
    editor.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        finish(true);
      }
      if (event.key === "Escape") {
        event.preventDefault();
        finish(false);
      }
    });
  }

  /* ---------------------------------------------------------------- 删除 */

  function removeAnnotation(annoId) {
    annotations = annotations.filter((a) => a.id !== annoId);
    if (activeId === annoId) activeId = null;
    reanchor();
    hasDraft = annotations.length > 0;
    syncDraft();
    toast(t("toastDeleted"));
  }

  /* ---------------------------------------------------------------- 保存 */

  function saveToFile() {
    if (!annotations.length) {
      const ok = window.confirm("当前没有批注。仍然把文件保存一份吗？（会清掉文件里已有的批注数据）");
      if (!ok) return;
    }

    // 保存前重算一次锚点，保证文件里存的都是干净 DOM 的序号
    rebaseAnchors();

    // 保存前先把内存状态和文件内容对齐：清掉高亮包裹、把批注写进 <head>
    // 把当前每条批注的 Range 一起传过去，序列化时才能把高亮写进正文
    // 传两个定位器：文字批注给 Range，元素批注给 Element（都带上定位精度）
    const html = window.__htmlAnnoSerialize(
      annotations,
      (id) => {
        const mark = marks.get(id);
        return mark && mark.range ? { range: mark.range, quality: mark.quality } : null;
      },
      (id) => {
        const mark = marks.get(id);
        return mark && mark.element ? { el: mark.element, quality: mark.quality } : null;
      },
    );
    const fileName = guessFileName();

    downloadFile(html, fileName);
    hasDraft = false;
    clearDraft();
    styleSaveButton();
    toast(`已导出 ${fileName}，用它替换原文件即可`);
  }

  /**
   * 触发浏览器下载。
   *
   * 走扩展的 downloads 权限（见 background.js），会落到浏览器默认下载目录；
   * 同名文件由浏览器的「下载前询问保存位置」设置决定是覆盖还是加序号。
   *
   * 这里不再用 File System Access 选文件夹：多弹一次对话框，实际收益不大，
   * 大多数情况下用户就是要一份文件自己替换。
   */
  function downloadFile(html, fileName) {
    const blob = new Blob([html], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    a.style.display = "none";
    document.documentElement.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  /**
   * 猜一个文件名。
   * file:// 下 location.pathname 就是真实路径，直接用；
   * http(s) 下拿不到原始文件名，退化成 title + .html。
   */
  function guessFileName() {
    if (location.protocol === "file:") {
      const raw = decodeURIComponent(location.pathname.split("/").pop() || "");
      if (raw && /\.html?$/i.test(raw)) return raw;
    }
    const title = (document.title || "document").replace(/[\\/:*?"<>|]/g, "_").trim();
    return `${title || "document"}.html`;
  }

  /* ---------------------------------------------------------------- 提示 */

  let toastTimer = 0;
  function toast(text) {
    const el = document.createElement("div");
    el.className = "html-anno-toast";
    el.textContent = text;
    document.documentElement.appendChild(el);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.remove(), 2600);
  }

  /* ------------------------------------------------------------ 消息通道 */

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg.type !== "string") return;
    if (msg.type === "html-anno:save") {
      saveToFile();
      sendResponse({ ok: true });
    }
    if (msg.type === "html-anno:toggle") {
      if (panelEl && panelEl.classList.contains("html-anno-open")) {
        closePanel();
      } else {
        openPanel();
      }
      sendResponse({ ok: true });
    }
    // 设置改成「本页不生效」时，把插件自己造的一切原地拆掉，不刷新页面
    if (msg.type === "html-anno:unload") {
      teardown();
      sendResponse({ ok: true });
    }
    // 设置改回「本页生效」时，原地重新起来，同样不刷新页面
    if (msg.type === "html-anno:enable") {
      window.__htmlAnnoStarted = false;
      start();
      sendResponse({ ok: true });
    }
  });

  /**
   * 自我拆卸：停掉观察器和定时器、移除侧栏/把手/提示/连线，
   * 把页面还原成没装插件的样子。已经画上的高亮也一并拆掉。
   */
  window.__htmlAnnoTeardown = teardown;

  function teardown() {
    stopObserver();
    clearTimeout(reanchorTimer);
    clearTimeout(textSettleTimer);
    clearTimeout(connectorTimer);
    window.removeEventListener("scroll", scheduleConnectors);
    window.removeEventListener("resize", scheduleConnectors);
    try {
      clearHighlights();
      removeConnectors();
    } catch (err) {
      /* 拆不掉也不影响后续移除容器 */
    }
    for (const id of [
      "html-anno-root",
      "html-anno-handle",
      "html-anno-tooltip",
      "html-anno-hoverbox",
      CONNECTOR_ID,
    ]) {
      for (const node of Array.from(document.querySelectorAll("#" + id))) node.remove();
    }
    document.body.classList.remove("html-anno-panelled", "html-anno-panelled-left");
    document.documentElement.classList.remove("html-anno-picking");
    panelEl = null;
    handleEl = null;
    tooltipEl = null;
    listEl = null;
  }

  /* ------------------------------------------------------------------ 入口 */

  // 标记注入完成，便于外部（含自动化测试）确认脚本已生效。
  //
  // 注意：这里不能写 `if (loaded) return;`。
  // 四个脚本共享同一个隔离环境，一旦跳过本文件，anchor.js 等留下的
  // 顶层声明还在，重新注入时会直接抛 "Identifier already declared"，
  // 整个批次失败。正确的做法是：先拆旧实例，再重新建。
  if (window.__htmlAnnoLoaded) {
    try {
      if (window.__htmlAnnoTeardown) window.__htmlAnnoTeardown();
    } catch (err) {
      /* 拆不掉就继续，重建时会覆盖 UI */
    }
  }
  window.__htmlAnnoLoaded = true;

  /* ------------------------------------------------------------ 生效范围 */

  /**
   * 设置里可以限定只在本地文件或只在网络地址上启用批注。
   * 关闭时既不建侧栏也不监听 DOM，页面上完全看不出插件存在。
   */
  const SETTINGS_KEY = "html-anno-settings";

  function normalizeScope(value) {
    return value === "local" || value === "web" ? value : "all";
  }

  function scopeAllows(scope, url) {
    if (scope === "all") return true;
    let protocol = "";
    try {
      protocol = new URL(url).protocol;
    } catch (err) {
      return false;
    }
    if (scope === "local") return protocol === "file:";
    if (scope === "web") return protocol === "http:" || protocol === "https:";
    return false;
  }

  /** 读一次设置；读不到就按「全部生效」处理，避免插件突然失灵。 */
  async function readScope() {
    try {
      const stored = await chrome.storage.sync.get(SETTINGS_KEY);
      const value = stored && stored[SETTINGS_KEY];
      return normalizeScope(value && value.scope);
    } catch (err) {
      return "all";
    }
  }

  // 页面加载时已经按范围判断过一次；但用户可能随后改设置，
  // 或者脚本被重复注入。两种情况都必须重新判断，不能只靠首次判断。

  /**
   * boot 可能被调用多次（设置来回切），用一个挂在页面上的标记挡住重复初始化。
   * 标记必须挂在页面上而不是模块变量里：脚本可能被重新注入，模块变量会重置。
   */
  async function start() {
    if (window.__htmlAnnoStarted) {
      return;
    }
    const scope = await readScope();
    if (!scopeAllows(scope, location.href)) return;
    window.__htmlAnnoStarted = true;
    try {
      if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", boot, { once: true });
      } else {
        boot();
      }
    } catch (err) {
      window.__htmlAnnoStarted = false;
    }
  }

  /**
   * 设置变化时重新判断当前页面该不该启用。
   *
   * 后台虽然会主动发注入消息，但那依赖它算得准、且消息没丢。
   * 内容脚本自己也监听一遍，才是可靠的：页面自己知道自己是什么地址。
   */
  if (chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "sync" || !changes[SETTINGS_KEY]) return;
      // 后台已经在处理时，别和它抢：它会负责注入或拆卸。
      // 这里只处理「页面自己发现的」情况，防止用户关了浏览器后台没反应过来。
      if (window.__htmlAnnoReinjecting) return;
      const next = changes[SETTINGS_KEY].newValue;
      const scope = normalizeScope(next && next.scope);
      if (!scopeAllows(scope, location.href)) {
        teardown();
      } else {
        window.__htmlAnnoStarted = false;
        start();
      }
    });
  }

  // 后台即将重新注入自己：先把实例收好，避免「刚建好又被自己拆掉」
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.type !== "html-anno:reenable") return;
    window.__htmlAnnoReinjecting = true;
    teardown();
    window.__htmlAnnoStarted = false;
    window.__htmlAnnoLoaded = false;
    sendResponse({ ok: true });
  });

  start();
})();
