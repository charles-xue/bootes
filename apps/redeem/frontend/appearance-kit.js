/**
 * 通用「外观自定义」工具包（零依赖 / 单文件）
 * - 右下角悬浮入口，打开面板后可切换「背景」与「鼠标动效」，设置自动存本机 localStorage。
 * - 通过 window.__APPEARANCE__ 配置主题色、明暗模式与需要透化的根节点选择器。
 * - 删除引入处的一行 script/import 即完全回滚，不改动任何业务 DOM。
 */
(function () {
  'use strict'
  if (window.__APPEARANCE_KIT_READY__) return
  window.__APPEARANCE_KIT_READY__ = true

  var cfg = Object.assign({
    key: 'app',
    name: '外观',
    accent: '#6366f1',
    accent2: '#a855f7',
    mode: 'dark',
    transparentSelectors: []
  }, window.__APPEARANCE__ || {})

  var STORE = 'ap:' + cfg.key + ':appearance'
  var reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches

  var BACKGROUNDS = [
    { id: 'default', label: '默认', desc: '保留应用原样' },
    { id: 'aurora', label: '极光', desc: '流动的柔和光带' },
    { id: 'nebula', label: '星云', desc: '深邃星空漫游' },
    { id: 'grid', label: '网格', desc: '科技感光栅' },
    { id: 'twilight', label: '暮光', desc: '暖色渐变余晖' }
  ]
  var EFFECTS = [
    { id: 'none', label: '关闭', desc: '不启用鼠标特效' },
    { id: 'glow', label: '光晕', desc: '柔和光点跟随' },
    { id: 'trail', label: '拖尾', desc: '粒子流动轨迹' },
    { id: 'sparkle', label: '星光', desc: '点击迸发星芒' },
    { id: 'ripple', label: '涟漪', desc: '点击扩散水波' }
  ]

  var DEFAULTS = { bg: 'default', fx: 'none', bi: 70, ei: 70 }
  // 一键搭配：每套预设组合背景、动效与两项强度
  var PRESETS = [
    { id: 'pure',   label: '原样',     bg: 'default',  fx: 'none',    bi: 70, ei: 70 },
    { id: 'aurora', label: '极光灵感', bg: 'aurora',   fx: 'glow',    bi: 82, ei: 72 },
    { id: 'cosmos', label: '深空沉浸', bg: 'nebula',   fx: 'sparkle', bi: 90, ei: 85 },
    { id: 'tech',   label: '科技律动', bg: 'grid',     fx: 'ripple',  bi: 78, ei: 80 },
    { id: 'dusk',   label: '暖光暮色', bg: 'twilight', fx: 'trail',   bi: 74, ei: 68 }
  ]
  function clampInt(v, d) {
    var n = parseInt(v, 10)
    return isNaN(n) ? d : Math.max(0, Math.min(100, n))
  }
  function load() {
    try {
      var raw = localStorage.getItem(STORE)
      if (!raw) return Object.assign({}, DEFAULTS)
      var v = JSON.parse(raw)
      return {
        bg: valid(v.bg, BACKGROUNDS) ? v.bg : 'default',
        fx: valid(v.fx, EFFECTS) ? v.fx : 'none',
        bi: clampInt(v.bi, 70),
        ei: clampInt(v.ei, 70)
      }
    } catch (e) { return Object.assign({}, DEFAULTS) }
  }
  function valid(id, list) { return list.some(function (x) { return x.id === id }) }
  function save(state) { try { localStorage.setItem(STORE, JSON.stringify(state)) } catch (e) {} }

  var state = load()
  if (reduceMotion) state.fx = 'none'

  // ---------- 注入样式 ----------
  function hex2rgba(hex, a) {
    var h = String(hex).replace('#', '')
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2]
    var n = parseInt(h, 16)
    if (isNaN(n)) return 'rgba(99,102,241,' + a + ')'
    return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')'
  }

  function buildCSS() {
    var sel = cfg.transparentSelectors.map(function (s) {
      return 'html[data-ap-bg]:not([data-ap-bg="default"]) ' + s
    }).join(',\n')
    var transparentBlock = sel ? sel + ',\n' : ''
    var base = cfg.mode === 'light' ? '#f6f8fc' : '#0a0c16'
    return [
      ':root{--ap-a:' + cfg.accent + ';--ap-b:' + cfg.accent2 + ';--ap-a-12:' + hex2rgba(cfg.accent, .12) + ';--ap-a-28:' + hex2rgba(cfg.accent, .28) + ';}',
      '.ap-bg{position:fixed;inset:0;z-index:-1;pointer-events:none;overflow:hidden;background:' + base + ';}',
      '.ap-bg[hidden]{display:none}',
      '.ap-bg-deco{position:absolute;inset:0;opacity:var(--ap-bg-i,.7);transition:opacity .25s ease}',
      '.ap-blob{position:absolute;border-radius:50%;filter:blur(72px);opacity:.5;will-change:transform;}',
      '@keyframes ap-a{0%,100%{transform:translate3d(0,0,0) scale(1)}50%{transform:translate3d(7%,-5%,0) scale(1.12)}}',
      '@keyframes ap-b{0%,100%{transform:translate3d(0,0,0) scale(1.06)}50%{transform:translate3d(-8%,6%,0) scale(.95)}}',
      '@keyframes ap-c{0%,100%{transform:translate3d(0,0,0)}50%{transform:translate3d(4%,7%,0)}}',
      '.ap-bg[data-theme="aurora"] .ap-blob:nth-child(1){width:52vw;height:52vw;left:-10vw;top:-16vw;background:var(--ap-a);animation:ap-a 20s ease-in-out infinite}',
      '.ap-bg[data-theme="aurora"] .ap-blob:nth-child(2){width:46vw;height:46vw;right:-8vw;top:6vh;background:var(--ap-b);animation:ap-b 24s ease-in-out infinite}',
      '.ap-bg[data-theme="aurora"] .ap-blob:nth-child(3){width:40vw;height:40vw;left:22vw;bottom:-20vw;background:#38bdf8;opacity:.32;animation:ap-c 28s ease-in-out infinite}',
      '.ap-bg[data-theme="nebula"] .ap-bg-deco{background:radial-gradient(circle at 18% 12%,' + hex2rgba(cfg.accent, .35) + ',transparent 42%),radial-gradient(circle at 82% 78%,' + hex2rgba(cfg.accent2, .32) + ',transparent 46%),#070a14;}',
      '.ap-bg[data-theme="nebula"] .ap-bg-deco::before{content:"";position:absolute;inset:0;background-image:radial-gradient(1px 1px at 18px 26px,rgba(255,255,255,.55),transparent),radial-gradient(1px 1px at 92px 64px,rgba(255,255,255,.4),transparent),radial-gradient(1.5px 1.5px at 148px 112px,rgba(255,255,255,.5),transparent);background-size:190px 170px,230px 210px,310px 290px;animation:ap-c 40s linear infinite;opacity:.7}',
      '.ap-bg[data-theme="grid"] .ap-bg-deco{background-color:' + (cfg.mode === 'light' ? '#f4f7fd' : '#0a0d18') + ';background-image:linear-gradient(' + hex2rgba(cfg.accent, .14) + ' 1px,transparent 1px),linear-gradient(90deg,' + hex2rgba(cfg.accent, .14) + ' 1px,transparent 1px),radial-gradient(circle at 50% 0%,' + hex2rgba(cfg.accent2, .22) + ',transparent 55%);background-size:46px 46px,46px 46px,100% 100%;}',
      '.ap-bg[data-theme="twilight"] .ap-bg-deco{background:linear-gradient(135deg,' + hex2rgba(cfg.accent, .9) + ' 0%,' + hex2rgba(cfg.accent2, .82) + ' 48%,#f59e0b 130%);background-size:180% 180%;animation:ap-a 26s ease-in-out infinite}',
      transparentBlock + 'html[data-ap-bg]:not([data-ap-bg="default"]),\n' + transparentBlock + 'html[data-ap-bg]:not([data-ap-bg="default"]) body{background:transparent !important;}',

      '.ap-fx{position:fixed;inset:0;z-index:9000;pointer-events:none}',
      '.ap-fx[hidden]{display:none}',

      '.ap-launch{position:fixed;right:22px;bottom:22px;z-index:10000;width:46px;height:46px;border-radius:15px;border:1px solid var(--ap-a-28);cursor:pointer;display:flex;align-items:center;justify-content:center;background:' + (cfg.mode === 'light' ? 'rgba(255,255,255,.82)' : 'rgba(22,24,38,.82)') + ';backdrop-filter:blur(14px);box-shadow:0 10px 28px -12px ' + hex2rgba(cfg.accent, .65) + ',inset 0 1px 0 rgba(255,255,255,.18);transition:transform .2s ease,box-shadow .2s ease;animation:ap-float 6s ease-in-out infinite}',
      '.ap-launch:hover{transform:translateY(-3px) scale(1.05);box-shadow:0 16px 34px -12px ' + hex2rgba(cfg.accent, .8) + '}',
      '.ap-launch:active{transform:scale(.96)}',
      '.ap-launch svg{width:21px;height:21px;stroke:url(#ap-grad);fill:none;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}',
      '@keyframes ap-float{0%,100%{transform:translateY(0)}50%{transform:translateY(-4px)}}',

      '.ap-panel{position:fixed;right:22px;bottom:78px;z-index:10001;width:318px;max-width:calc(100vw - 32px);border-radius:18px;padding:18px;border:1px solid var(--ap-a-28);background:' + (cfg.mode === 'light' ? 'rgba(255,255,255,.92)' : 'rgba(18,20,32,.9)') + ';backdrop-filter:blur(20px) saturate(160%);box-shadow:0 24px 60px -24px rgba(0,0,0,.55),inset 0 1px 0 rgba(255,255,255,.14);color:' + (cfg.mode === 'light' ? '#1f2740' : '#eef0f8') + ';font-family:inherit;transform-origin:bottom right;transition:opacity .18s ease,transform .18s ease}',
      '.ap-panel[hidden]{display:none}',
      '.ap-panel.closing{opacity:0;transform:translateY(8px) scale(.96)}',
      '.ap-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:14px}',
      '.ap-title{display:flex;align-items:center;gap:9px;font-size:14px;font-weight:650;letter-spacing:.02em}',
      '.ap-title i{width:8px;height:8px;border-radius:50%;background:linear-gradient(135deg,var(--ap-a),var(--ap-b));box-shadow:0 0 12px var(--ap-a)}',
      '.ap-close{border:0;background:transparent;color:inherit;opacity:.55;cursor:pointer;font-size:19px;line-height:1;padding:2px 6px;border-radius:8px}',
      '.ap-close:hover{opacity:1;background:var(--ap-a-12)}',
      '.ap-label{font-size:10px;letter-spacing:.14em;text-transform:uppercase;opacity:.5;margin:14px 0 8px;font-weight:600}',
      '.ap-grid{display:grid;grid-template-columns:repeat(5,1fr);gap:7px}',
      '.ap-opt{position:relative;border:1px solid transparent;border-radius:11px;padding:7px 3px 6px;background:' + (cfg.mode === 'light' ? 'rgba(15,23,42,.04)' : 'rgba(255,255,255,.05)') + ';color:inherit;cursor:pointer;text-align:center;font-size:10px;transition:border-color .18s,background .18s,transform .18s;display:flex;flex-direction:column;align-items:center;gap:6px}',
      '.ap-opt:hover{transform:translateY(-2px);background:var(--ap-a-12)}',
      '.ap-opt[aria-pressed="true"]{border-color:var(--ap-a);background:var(--ap-a-12);box-shadow:0 0 0 1px var(--ap-a-28) inset}',
      '.ap-swatch{width:100%;height:30px;border-radius:7px;border:1px solid rgba(127,127,127,.18)}',
      '.ap-swatch[data-bg="default"]{background:linear-gradient(135deg,#94a3b8,#64748b)}',
      '.ap-swatch[data-bg="aurora"]{background:linear-gradient(135deg,#0ea5e9,#a855f7,#38bdf8)}',
      '.ap-swatch[data-bg="nebula"]{background:radial-gradient(circle at 30% 30%,#6366f1,#0b1024 70%)}',
      '.ap-swatch[data-bg="grid"]{background-color:#0f172a;background-image:linear-gradient(rgba(99,102,241,.4) 1px,transparent 1px),linear-gradient(90deg,rgba(99,102,241,.4) 1px,transparent 1px);background-size:9px 9px}',
      '.ap-swatch[data-bg="twilight"]{background:linear-gradient(135deg,#f97316,#db2777,#7c3aed)}',
      '.ap-ico{width:30px;height:30px;border-radius:7px;display:flex;align-items:center;justify-content:center;background:' + (cfg.mode === 'light' ? 'rgba(15,23,42,.05)' : 'rgba(255,255,255,.05)') + '}',
      '.ap-ico svg{width:17px;height:17px;stroke:currentColor;fill:none;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}',
      '.ap-slider{display:flex;align-items:center;gap:10px;margin:9px 0;font-size:11px}',
      '.ap-slider label{width:52px;flex:none;opacity:.7}',
      '.ap-slider output{width:30px;flex:none;text-align:right;font-variant-numeric:tabular-nums;opacity:.85;font-size:10px}',
      '.ap-range{flex:1;-webkit-appearance:none;appearance:none;height:4px;border-radius:4px;background:linear-gradient(90deg,var(--ap-a) var(--ap-fill,70%),var(--ap-a-12) var(--ap-fill,70%));outline:none;cursor:pointer}',
      '.ap-range::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:14px;height:14px;border-radius:50%;background:#fff;border:2px solid var(--ap-a);box-shadow:0 1px 6px ' + hex2rgba(cfg.accent, .5) + ';cursor:grab}',
      '.ap-range::-moz-range-thumb{width:12px;height:12px;border-radius:50%;background:#fff;border:2px solid var(--ap-a);box-shadow:0 1px 6px ' + hex2rgba(cfg.accent, .5) + ';cursor:grab}',
      '.ap-foot{display:flex;align-items:center;justify-content:space-between;margin-top:16px;padding-top:13px;border-top:1px solid var(--ap-a-12);font-size:10px;opacity:.65}',
      '.ap-reset{border:1px solid var(--ap-a-28);background:transparent;color:inherit;border-radius:8px;padding:5px 10px;font-size:10px;cursor:pointer;opacity:.9}',
      '.ap-reset:hover{background:var(--ap-a-12);opacity:1}',
      '.ap-code-toggle{border:0;background:transparent;color:var(--ap-a);cursor:pointer;font-size:10px;padding:4px 6px;border-radius:6px;text-decoration:underline dotted;text-underline-offset:2px}',
      '.ap-code-toggle:hover{background:var(--ap-a-12)}',
      '.ap-code{display:none;margin-top:10px;padding:10px;border-radius:10px;background:' + (cfg.mode === 'light' ? 'rgba(15,23,42,.04)' : 'rgba(255,255,255,.05)') + '}',
      '.ap-code.open{display:block}',
      '.ap-code-tip{font-size:9.5px;opacity:.6;line-height:1.5;margin-bottom:7px}',
      '.ap-code-row{display:flex;gap:6px}',
      '.ap-code-input{flex:1;min-width:0;border:1px solid var(--ap-a-28);border-radius:8px;padding:7px 9px;font-size:11px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;background:transparent;color:inherit;outline:none}',
      '.ap-code-input:focus{border-color:var(--ap-a)}',
      '.ap-code-btn{border:1px solid var(--ap-a-28);background:var(--ap-a-12);color:inherit;border-radius:8px;padding:0 10px;font-size:10px;cursor:pointer;white-space:nowrap;transition:background .18s}',
      '.ap-code-btn:hover{background:var(--ap-a-28)}',
      '.ap-code-msg{font-size:9.5px;min-height:12px;margin-top:6px;opacity:.85}',
      '.ap-code-msg.ok{color:#16a34a}',
      '.ap-code-msg.err{color:#ef4444}',
      '.ap-presets{display:flex;gap:6px;flex-wrap:wrap;margin-top:2px}',
      '.ap-preset{flex:1;min-width:0;border:1px solid var(--ap-a-28);background:transparent;color:inherit;border-radius:9px;padding:8px 3px;font-size:10px;cursor:pointer;transition:transform .18s,background .18s,border-color .18s;white-space:nowrap;opacity:.82}',
      '.ap-preset:hover{background:var(--ap-a-12);opacity:1;transform:translateY(-1px)}',
      '.ap-preset[aria-pressed="true"]{border-color:var(--ap-a);background:var(--ap-a-12);color:var(--ap-a);font-weight:700;opacity:1;box-shadow:0 0 0 1px var(--ap-a-28) inset}',
      '@media (prefers-reduced-motion: reduce){.ap-launch,.ap-bg,.ap-bg *{animation:none !important}.ap-panel,.ap-opt,.ap-launch{transition:none !important}}'
    ].join('\n')
  }

  var styleEl = document.createElement('style')
  styleEl.id = 'ap-kit-style'
  styleEl.textContent = buildCSS()
  document.head.appendChild(styleEl)

  var defs = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  defs.setAttribute('width', '0'); defs.setAttribute('height', '0')
  defs.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden'
  defs.innerHTML = '<defs><linearGradient id="ap-grad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="' + cfg.accent + '"/><stop offset="1" stop-color="' + cfg.accent2 + '"/></linearGradient></defs>'
  document.body.appendChild(defs)

  // ---------- 背景层 ----------
  var bg = document.createElement('div')
  bg.className = 'ap-bg'
  bg.innerHTML = '<div class="ap-bg-deco"><div class="ap-blob"></div><div class="ap-blob"></div><div class="ap-blob"></div></div>'
  document.body.insertBefore(bg, document.body.firstChild)

  // ---------- 鼠标特效画布 ----------
  var canvas = document.createElement('canvas')
  canvas.className = 'ap-fx'
  var ctx = canvas.getContext('2d')
  document.body.appendChild(canvas)
  var particles = [], rings = [], ghosts = [], raf = 0, mouse = { x: -999, y: -999 }, lastEmit = 0
  var dpr = Math.min(window.devicePixelRatio || 1, 2)

  function resize() {
    canvas.width = Math.floor(innerWidth * dpr)
    canvas.height = Math.floor(innerHeight * dpr)
    canvas.style.width = innerWidth + 'px'
    canvas.style.height = innerHeight + 'px'
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  }
  window.addEventListener('resize', resize)
  resize()

  function rand(a, b) { return a + Math.random() * (b - a) }
  function emit(x, y, n, burst) {
    for (var i = 0; i < n; i++) {
      var ang = burst ? rand(0, Math.PI * 2) : rand(-0.6, 0.6) - Math.PI / 2
      var spd = burst ? rand(1.2, 4.2) : rand(0.4, 1.6)
      particles.push({
        x: x, y: y, vx: Math.cos(ang) * spd, vy: Math.sin(ang) * spd,
        life: 1, decay: burst ? rand(.012, .024) : rand(.02, .035),
        size: burst ? rand(1.2, 2.8) : rand(1, 2.4),
        hue: Math.random() < .5 ? cfg.accent : cfg.accent2
      })
    }
  }
  function tick(t) {
    ctx.clearRect(0, 0, innerWidth, innerHeight)
    var gain = state.ei / 70
    if (state.fx === 'glow') {
      ghosts.push({ x: mouse.x, y: mouse.y, life: 1 })
      if (ghosts.length > 12) ghosts.shift()
      ghosts.forEach(function (g, i) {
        g.life -= .06 * gain
        if (g.life <= 0) return
        var r = (34 + i * 3.4) * (0.65 + gain * 0.35)
        var grd = ctx.createRadialGradient(g.x, g.y, 0, g.x, g.y, r)
        grd.addColorStop(0, hex2rgba(cfg.accent, .11 * g.life * gain))
        grd.addColorStop(0.5, hex2rgba(cfg.accent, .05 * g.life * gain))
        grd.addColorStop(1, hex2rgba(cfg.accent, 0))
        ctx.fillStyle = grd
        ctx.beginPath(); ctx.arc(g.x, g.y, r, 0, Math.PI * 2); ctx.fill()
      })
    } else if (state.fx === 'trail') {
      if (t - lastEmit > 22) { emit(mouse.x, mouse.y, Math.max(1, Math.round(2 * gain)), false); lastEmit = t }
    }
    particles = particles.filter(function (p) {
      p.x += p.vx; p.y += p.vy; p.vx *= .97; p.vy *= .97; p.life -= p.decay
      if (p.life <= 0) return false
      ctx.globalAlpha = Math.max(0, p.life)
      ctx.fillStyle = p.hue
      ctx.beginPath(); ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2); ctx.fill()
      return true
    })
    ctx.globalAlpha = 1
    rings = rings.filter(function (r) {
      r.life -= .018
      if (r.life <= 0) return false
      ctx.strokeStyle = hex2rgba(cfg.accent, r.life * .55 * (r.gain || 1))
      ctx.lineWidth = (2 * r.life + .4) * (0.7 + (r.gain || 1) * 0.3)
      ctx.beginPath(); ctx.arc(r.x, r.y, (1 - r.life) * 46 + 4, 0, Math.PI * 2); ctx.stroke()
      return true
    })
    raf = requestAnimationFrame(tick)
  }
  function startFx() {
    if (reduceMotion || state.fx === 'none') { canvas.hidden = true; if (raf) cancelAnimationFrame(raf); raf = 0; ctx.clearRect(0, 0, innerWidth, innerHeight); return }
    canvas.hidden = false
    particles = []; rings = []; ghosts = []
    if (!raf) raf = requestAnimationFrame(tick)
  }
  document.addEventListener('pointermove', function (e) { mouse.x = e.clientX; mouse.y = e.clientY }, { passive: true })
  document.addEventListener('pointerdown', function (e) {
    if (e.target.closest && e.target.closest('.ap-panel,.ap-launch')) return
    var gain = state.ei / 70
    if (state.fx === 'sparkle') emit(e.clientX, e.clientY, Math.max(4, Math.round(16 * gain)), true)
    else if (state.fx === 'ripple') rings.push({ x: e.clientX, y: e.clientY, life: 1, gain: gain })
  }, { passive: true })

  function encodeState(v) {
    return 'ap1:' + v.bg + '.' + v.fx + '.' + v.bi + '.' + v.ei
  }
  function decodeState(text) {
    var t = String(text || '').trim()
    if (t.indexOf('ap1:') !== 0) return null
    var parts = t.slice(4).split('.')
    if (parts.length !== 4) return null
    var bg = parts[0], fx = parts[1]
    if (!valid(bg, BACKGROUNDS) || !valid(fx, EFFECTS)) return null
    return { bg: bg, fx: fx, bi: clampInt(parts[2], 70), ei: clampInt(parts[3], 70) }
  }
  function copyText(text, cb) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () { cb(true) }, function () { fallback() })
      } else fallback()
    } catch (e) { fallback() }
    function fallback() {
      try {
        var ta = document.createElement('textarea')
        ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0'
        document.body.appendChild(ta); ta.select()
        var ok = document.execCommand('copy')
        document.body.removeChild(ta)
        cb(!!ok)
      } catch (e) { cb(false) }
    }
  }
  function presetById(id) {
    for (var i = 0; i < PRESETS.length; i++) if (PRESETS[i].id === id) return PRESETS[i]
    return null
  }
  function apply() {
    document.documentElement.setAttribute('data-ap-bg', state.bg)
    if (state.bg === 'default') { bg.hidden = true }
    else { bg.hidden = false; bg.setAttribute('data-theme', state.bg) }
    document.documentElement.style.setProperty('--ap-bg-i', String(state.bi / 100))
    startFx()
    save(state)
    document.querySelectorAll('.ap-opt').forEach(function (el) {
      var group = el.getAttribute('data-group')
      el.setAttribute('aria-pressed', String(state[group] === el.getAttribute('data-value')))
    })
    document.querySelectorAll('.ap-preset').forEach(function (el) {
      var pr = presetById(el.getAttribute('data-preset'))
      var match = !!pr && state.bg === pr.bg && state.fx === pr.fx && state.bi === pr.bi && state.ei === pr.ei
      el.setAttribute('aria-pressed', String(match))
    })
    document.querySelectorAll('.ap-range').forEach(function (r) {
      var k = r.getAttribute('data-key')
      r.value = state[k]
      r.style.setProperty('--ap-fill', state[k] + '%')
      var out = r.parentNode.querySelector('output')
      if (out) out.textContent = state[k]
    })
    var codeInput = panel.querySelector('.ap-code-input')
    if (codeInput && document.activeElement !== codeInput) codeInput.value = encodeState(state)
  }

  // ---------- 面板 UI ----------
  var panel = document.createElement('div')
  panel.className = 'ap-panel'
  panel.setAttribute('role', 'dialog')
  panel.setAttribute('aria-label', cfg.name + '外观自定义')
  panel.hidden = true
  var icon = function (paths) { return '<svg viewBox="0 0 24 24">' + paths + '</svg>' }
  var effectIcons = {
    none: icon('<circle cx="12" cy="12" r="8"/><path d="M5 5l14 14"/>'),
    glow: icon('<circle cx="12" cy="12" r="4"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M19 5l-2 2M7 17l-2 2"/>'),
    trail: icon('<path d="M4 18c5 0 6-12 12-12 2 0 3 1 3 3"/><circle cx="4" cy="18" r="1.5"/><circle cx="19" cy="9" r="1.5"/>'),
    sparkle: icon('<path d="M12 3l2 6 6 2-6 2-2 6-2-6-6-2 6-2z"/><path d="M19 3l1 2 2 1-2 1-1 2-1-2-2-1 2-1z"/>'),
    ripple: icon('<circle cx="12" cy="12" r="2"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="10"/>')
  }
  var bgHtml = BACKGROUNDS.map(function (b) {
    return '<button class="ap-opt" data-group="bg" data-value="' + b.id + '" aria-pressed="false" title="' + b.desc + '"><span class="ap-swatch" data-bg="' + b.id + '"></span>' + b.label + '</button>'
  }).join('')
  var fxHtml = EFFECTS.map(function (f) {
    return '<button class="ap-opt" data-group="fx" data-value="' + f.id + '" aria-pressed="false" title="' + f.desc + '"><span class="ap-ico">' + effectIcons[f.id] + '</span>' + f.label + '</button>'
  }).join('')
  var presetHtml = PRESETS.map(function (p) {
    return '<button class="ap-preset" data-preset="' + p.id + '" aria-pressed="false" title="' + p.bg + ' + ' + p.fx + '">' + p.label + '</button>'
  }).join('')
  panel.innerHTML =
    '<div class="ap-head"><div class="ap-title"><i></i>' + cfg.name + ' · 外观自定义</div><button class="ap-close" aria-label="关闭">×</button></div>' +
    '<div class="ap-label">一键搭配</div><div class="ap-presets">' + presetHtml + '</div>' +
    '<div class="ap-label">背景风格</div><div class="ap-grid">' + bgHtml + '</div>' +
    '<div class="ap-label">鼠标动效</div><div class="ap-grid">' + fxHtml + '</div>' +
    '<div class="ap-label">强度调节</div>' +
    '<div class="ap-slider"><label for="ap-bi">背景浓度</label><input id="ap-bi" class="ap-range" type="range" min="0" max="100" value="' + state.bi + '" data-key="bi" aria-label="背景浓度"><output>' + state.bi + '</output></div>' +
    '<div class="ap-slider"><label for="ap-ei">动效强度</label><input id="ap-ei" class="ap-range" type="range" min="0" max="100" value="' + state.ei + '" data-key="ei" aria-label="动效强度"><output>' + state.ei + '</output></div>' +
    '<div class="ap-foot"><span>' + (cfg.name) + ' · 设置自动保存在本机</span><span style="display:flex;gap:8px;align-items:center"><button class="ap-code-toggle">配置码</button><button class="ap-reset">恢复默认</button></span></div>' +
    '<div class="ap-code"><div class="ap-code-tip">复制配置码，到另一个项目粘贴并应用，即可同步同一套装扮。</div>' +
    '<div class="ap-code-row"><input class="ap-code-input" type="text" spellcheck="false" aria-label="外观配置码"><button class="ap-code-btn" data-act="copy">复制</button><button class="ap-code-btn" data-act="apply">应用</button></div>' +
    '<div class="ap-code-msg" role="status"></div></div>'
  document.body.appendChild(panel)

  var launch = document.createElement('button')
  launch.className = 'ap-launch'
  launch.setAttribute('aria-label', '外观自定义')
  launch.title = '外观自定义 · 背景与鼠标动效'
  launch.innerHTML = '<svg viewBox="0 0 24 24"><path d="M12 3l2.4 6.6L21 12l-6.6 2.4L12 21l-2.4-6.6L3 12l6.6-2.4z"/><circle cx="19" cy="5" r="1"/><circle cx="5" cy="19" r="1"/></svg>'
  document.body.appendChild(launch)

  function open() { panel.hidden = false; requestAnimationFrame(function () { panel.classList.remove('closing') }) }
  function close() { panel.classList.add('closing'); setTimeout(function () { panel.hidden = true }, 170) }
  launch.addEventListener('click', function () { panel.hidden ? open() : close() })
  panel.querySelector('.ap-close').addEventListener('click', close)
  panel.addEventListener('click', function (e) {
    var pbtn = e.target.closest('.ap-preset')
    if (pbtn) {
      var pr = presetById(pbtn.getAttribute('data-preset'))
      if (pr) {
        state = { bg: pr.bg, fx: (reduceMotion ? 'none' : pr.fx), bi: pr.bi, ei: pr.ei }
        apply()
      }
      return
    }
    var opt = e.target.closest('.ap-opt')
    if (opt) {
      var group = opt.getAttribute('data-group')
      state[group] = opt.getAttribute('data-value')
      apply()
      return
    }
    if (e.target.closest('.ap-reset')) {
      state = Object.assign({}, DEFAULTS)
      apply()
      return
    }
    if (e.target.closest('.ap-code-toggle')) {
      var box = panel.querySelector('.ap-code')
      box.classList.toggle('open')
      if (box.classList.contains('open')) {
        var ci = box.querySelector('.ap-code-input')
        ci.value = encodeState(state)
        setMsg(box, '')
        ci.focus(); ci.select()
      }
      return
    }
    var cb = e.target.closest('.ap-code-btn')
    if (cb) {
      var box = cb.closest('.ap-code')
      var ci = box.querySelector('.ap-code-input')
      var msg = box.querySelector('.ap-code-msg')
      if (cb.getAttribute('data-act') === 'copy') {
        var txt = ci.value || encodeState(state)
        copyText(txt, function (ok) {
          setMsg(box, ok ? '已复制，去其他项目粘贴即可' : '复制失败，请手动选中文本', ok)
        })
      } else {
        var parsed = decodeState(ci.value)
        if (!parsed) setMsg(box, '配置码无效，应为 ap1:背景.动效.浓度.强度', false)
        else {
          if (reduceMotion) parsed.fx = 'none'
          state = parsed
          apply(); setMsg(box, '已应用这套搭配', true)
        }
      }
      return
    }
  })
  function setMsg(box, text, ok) {
    var m = box.querySelector('.ap-code-msg')
    m.textContent = text || ''
    m.className = 'ap-code-msg' + (ok === true ? ' ok' : ok === false ? ' err' : '')
  }
  panel.addEventListener('input', function (e) {
    var range = e.target.closest('.ap-range')
    if (!range) return
    var k = range.getAttribute('data-key')
    state[k] = clampInt(range.value, 70)
    apply()
  })
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && !panel.hidden) close()
    if (e.altKey && (e.key === 'a' || e.key === 'A')) {
      var tag = (e.target && e.target.tagName || '').toLowerCase()
      if (tag === 'input' || tag === 'textarea') return
      e.preventDefault()
      panel.hidden ? open() : close()
    }
  })

  apply()
  window.AppearanceKit = {
    open: open,
    close: close,
    set: function (next) { state = Object.assign({}, state, next); apply() },
    get: function () { return Object.assign({}, state) }
  }
})()
