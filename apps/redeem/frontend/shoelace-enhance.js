/**
 * Bootes 兑换系统 · Shoelace 组件库渐进增强（独立文件，删除页面里的引入即回滚）
 * - 引入 Shoelace web components 的主题与 tooltip 组件，统一组件库视觉语言。
 * - 只给带 title 的图标按钮包一层 <sl-tooltip>，不改动 onclick / id / class，
 *   业务逻辑零影响；CDN 未加载时静默降级（原生 title 保留）。
 */
(function () {
  var CDN = 'https://cdn.jsdelivr.net/npm/@shoelace-style/shoelace@2.15.0/dist/';

  // 主题样式：把 Shoelace 变量接进页面的深蓝+绿主题
  var link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = CDN + 'themes/dark.css';
  document.head.appendChild(link);

  var theme = document.createElement('style');
  theme.textContent = [
    ':root{',
    '--sl-color-primary-400:#4ade80;--sl-color-primary-500:#22c55e;--sl-color-primary-600:#16a34a;',
    '--sl-border-radius-medium:8px;',
    '--sl-font-sans:Inter,-apple-system,"Segoe UI","PingFang SC",sans-serif;',
    '}'
  ].join('');
  document.head.appendChild(theme);

  // 组件库脚本 + tooltip 渐进增强
  var s = document.createElement('script');
  s.type = 'module';
  s.textContent =
    'import "' + CDN + 'shoelace.js";' +
    'try{await customElements.whenDefined("sl-tooltip");' +
    'document.querySelectorAll("button[title]").forEach(function(btn){' +
    'if(btn.parentElement&&btn.parentElement.tagName==="SL-TOOLTIP")return;' +
    'var tip=document.createElement("sl-tooltip");' +
    'tip.setAttribute("content",btn.getAttribute("title"));' +
    'btn.parentNode.insertBefore(tip,btn);tip.appendChild(btn);' +
    'btn.removeAttribute("title");});}catch(e){}';
  document.body.appendChild(s);
})();
