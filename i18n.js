/**
 * chrome.i18n 的薄封装。
 *
 * - content script 跑在隔离环境，但 chrome.i18n 直接在页面里可用
 * - 普通页面（popup / options）同样可用
 * - 找不到 key 时退回 key 本身，任何浏览器都能跑
 */
(function (root) {
  const hasI18n =
    typeof chrome !== "undefined" && chrome.i18n && typeof chrome.i18n.getMessage === "function";

  /**
   * 取翻译。缺失时返回 key，避免界面上出现 undefined。
   *
   * @param {string} key  messages.json 里的键
   * @param {...(string|number)} subs 占位符内容，对应 $1 $2 …
   */
  function t(key, ...subs) {
    if (!hasI18n) return key;
    const args = subs.map((v) => String(v));
    try {
      const msg = chrome.i18n.getMessage(key, args);
      return msg || key;
    } catch (err) {
      return key;
    }
  }

  /**
   * 把 DOM 上的 data-i18n 属性填成翻译文本。
   *
   * 支持三种目标：
   *   data-i18n         → textContent
   *   data-i18n-title   → title
   *   data-i18n-ph      → placeholder
   */
  function apply(root) {
    const scope = root || document;
    for (const el of Array.from(scope.querySelectorAll("[data-i18n]"))) {
      el.textContent = t(el.getAttribute("data-i18n"));
    }
    for (const el of Array.from(scope.querySelectorAll("[data-i18n-title]"))) {
      el.title = t(el.getAttribute("data-i18n-title"));
    }
    for (const el of Array.from(scope.querySelectorAll("[data-i18n-ph]"))) {
      el.placeholder = t(el.getAttribute("data-i18n-ph"));
    }
    // <html lang> 要反映真正渲染出来的语言，而不是浏览器语言：
    // 用一条只有英文/中文翻译不同的消息反推当前生效的 locale。
    try {
      if (hasI18n) {
        const marker = chrome.i18n.getMessage("popupScopeHeading") || "";
        document.documentElement.lang = /[一-鿿]/.test(marker) ? "zh-CN" : "en";
      }
    } catch (err) {
      /* 拿不到就保持原样 */
    }
  }

  root.HtmlAnnoI18n = { t, apply, hasI18n };

  // DOM 还在解析时立刻铺一遍，避免 data-i18n 元素先用 HTML 里的默认文案闪一下
  if (typeof document !== "undefined") {
    apply();
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", () => apply(), { once: true });
    }
  }
})(typeof self !== "undefined" ? self : this);
