export const THEMES = [
  { id: "light", icon: "☀️", label: "浅色" },
  { id: "dark", icon: "🌙", label: "深色" },
  { id: "ink", icon: "🖌️", label: "水墨" },
] as const;

const SANS = `-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", sans-serif`;
const SERIF = `Georgia, "Songti SC", "STSong", "Noto Serif SC", "Source Han Serif SC", serif`;
const KAI = `"Kaiti SC", "STKaiti", "KaiTi", "Songti SC", serif`;

const LIGHT = `
  --bg:#f8f6f1; --paper:none; --card:#ffffff; --card2:#f2f0ea; --fg:#182623; --muted:#5d6a66; --line:#e4e1d8; --line-soft:#efede6;
  --accent:#136b5e; --accent-fg:#ffffff; --accent-soft:#e6f2ef; --gold:#9a6523; --mark:rgba(19,107,94,.13);
  --shadow:0 1px 2px rgba(24,38,35,.04), 0 8px 24px rgba(24,38,35,.05);
  --shadow-lg:0 12px 36px rgba(24,38,35,.14);
  --bar-bg:rgba(248,246,241,.88);
  --font-body:${SANS}; --font-head:${SERIF}; --l:30%; --s:52%; --soft:94%;`;
const DARK = `
  --bg:#101514; --paper:none; --card:#161d1b; --card2:#1d2623; --fg:#ecf1ee; --muted:#92a39c; --line:#26322e; --line-soft:#1e2825;
  --accent:#42baa6; --accent-fg:#0c1513; --accent-soft:rgba(66,186,166,.13); --gold:#e0a958; --mark:rgba(66,186,166,.18);
  --shadow:0 1px 2px rgba(0,0,0,.22), 0 10px 28px rgba(0,0,0,.32);
  --shadow-lg:0 16px 42px rgba(0,0,0,.52);
  --bar-bg:rgba(16,21,20,.88);
  --font-body:${SANS}; --font-head:${SERIF}; --l:66%; --s:50%; --soft:17%;`;
const INK = `
  --bg:#f3ede0;
  --paper:radial-gradient(ellipse 70% 45% at 8% -5%, rgba(20,24,22,.08), transparent 60%),
          radial-gradient(ellipse 50% 35% at 105% 105%, rgba(20,24,22,.06), transparent 60%),
          radial-gradient(ellipse 30% 20% at 85% 10%, rgba(20,24,22,.035), transparent 70%);
  --card:rgba(255,252,245,.82); --card2:rgba(245,239,225,.76); --fg:#1a1a18; --muted:#615b50; --line:#d8ceb9; --line-soft:#e6decb;
  --accent:#a63320; --accent-fg:#fff8ee; --accent-soft:rgba(166,51,32,.09); --gold:#8b6324; --mark:rgba(166,51,32,.11);
  --shadow:0 1px 2px rgba(60,40,10,.05), 0 6px 20px rgba(60,40,10,.06);
  --shadow-lg:0 12px 34px rgba(45,30,10,.16);
  --bar-bg:rgba(243,237,224,.9);
  --font-body:${SERIF}; --font-head:${KAI}; --l:34%; --s:24%; --soft:91%;`;

/** <style> + pre-paint <script>, for the page <head>. */
export function themeHead(): string {
  return `<style>
:root, [data-theme="light"] {${LIGHT}
}
@media (prefers-color-scheme: dark) { :root:not([data-theme]) {${DARK}
} }
[data-theme="dark"] {${DARK}
}
[data-theme="ink"] {${INK}
}
html { background: var(--bg); -webkit-text-size-adjust: 100%; }
body { background: var(--paper), var(--bg); background-attachment: fixed; color: var(--fg); font-family: var(--font-body); }
@media (max-width: 900px), (hover: none) {
  body { background-attachment: scroll; }
}
[data-theme="ink"] h1, [data-theme="ink"] h2, [data-theme="ink"] h3 { font-weight: 600; letter-spacing: .02em; }
.theme-toggle { display:inline-flex; align-items:center; justify-content:center; gap:6px; border:1px solid var(--line); background:var(--card); color:var(--fg);
  border-radius:999px; padding:7px 12px; font:500 13px/1 ${SANS}; cursor:pointer; white-space:nowrap; transition:border-color .15s, background-color .15s; -webkit-tap-highlight-color: transparent; }
@media (hover: hover) {
  .theme-toggle:hover { border-color: var(--accent); background: var(--card2); }
}
@media (max-width: 900px), (hover: none) {
  .theme-toggle { min-height: 44px; min-width: 44px; padding: 0 12px; }
}
</style>
<script>(function(){var t,m=/[#&]theme=(light|dark|ink)/.exec(location.hash);try{if(m){t=m[1];localStorage.setItem("news-theme",t)}else{t=localStorage.getItem("news-theme")}}catch(e){t=m&&m[1]}if(!/^(light|dark|ink)$/.test(t||""))t=matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";document.documentElement.setAttribute("data-theme",t)})();</script>`;
}

/** The toggle button plus its script. Put it where the button should appear. */
export function themeToggle(): string {
  const themes = JSON.stringify(THEMES);
  return `<button id="theme-toggle" class="theme-toggle" type="button" title="切换配色：浅色 / 深色 / 水墨" aria-label="切换配色"></button>
<script>(function(){
  var T=${themes}, root=document.documentElement, btn=document.getElementById("theme-toggle");
  function cur(){return root.getAttribute("data-theme")||"light"}
  function show(){var t=T.find(function(x){return x.id===cur()})||T[0];btn.innerHTML='<span class="t-ico" aria-hidden="true">'+t.icon+'</span><span class="t-lbl">'+t.label+'</span>';btn.setAttribute("aria-label","切换配色（当前："+t.label+"）")}
  btn.addEventListener("click",function(){var i=T.findIndex(function(x){return x.id===cur()});var n=T[(i+1)%T.length].id;
    root.setAttribute("data-theme",n);try{localStorage.setItem("news-theme",n)}catch(e){}show();});
  document.addEventListener("click",function(e){var a=e.target.closest&&e.target.closest("a[href]");if(!a)return;
    var h=a.getAttribute("href");if(!h||/^(https?:|mailto:|#)/i.test(h)||!/\\.html(#.*)?$/i.test(h))return;
    a.setAttribute("href",h.replace(/#.*$/,"")+"#theme="+cur());},true);
  show();
})();</script>`;
}
