export const THEMES = [
  { id: "light", icon: "☀️", label: "浅色" },
  { id: "dark", icon: "🌙", label: "深色" },
  { id: "ink", icon: "🖌️", label: "水墨" },
] as const;

const SANS = `-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", sans-serif`;
const SERIF = `Georgia, "Songti SC", "STSong", "Noto Serif SC", "Source Han Serif SC", serif`;
const KAI = `"Kaiti SC", "STKaiti", "KaiTi", "Songti SC", serif`;

const LIGHT = `
  --bg:#f6f3ea; --paper:none; --card:#fffdf9; --card2:#eff3ec; --fg:#143633; --muted:#5a6c66; --line:#dce0d6;
  --accent:#13695d; --accent-fg:#ffffff; --accent-soft:#e3efe9; --gold:#9a6523; --mark:rgba(19,105,93,.13); --shadow:0 8px 28px rgba(20,54,51,.07);
  --font-body:${SANS}; --font-head:${SERIF}; --l:36%; --s:58%; --soft:93%;`;
const DARK = `
  --bg:#101514; --paper:none; --card:#171e1c; --card2:#1e2724; --fg:#edf2ef; --muted:#93a49d; --line:#283430;
  --accent:#3fb8a4; --accent-fg:#0d1614; --accent-soft:#17332e; --gold:#e0a958; --mark:rgba(63,184,164,.18); --shadow:0 10px 30px rgba(0,0,0,.45);
  --font-body:${SANS}; --font-head:${SERIF}; --l:66%; --s:54%; --soft:17%;`;
const INK = `
  --bg:#f2ecdf;
  --paper:radial-gradient(ellipse 70% 45% at 8% -5%, rgba(20,24,22,.09), transparent 60%),
          radial-gradient(ellipse 50% 35% at 105% 105%, rgba(20,24,22,.07), transparent 60%),
          radial-gradient(ellipse 30% 20% at 85% 10%, rgba(20,24,22,.04), transparent 70%);
  --card:rgba(255,252,244,.78); --card2:rgba(246,240,226,.7); --fg:#1a1a18; --muted:#5f5a50; --line:#d6ccb8;
  --accent:#a8321f; --accent-fg:#fff8ee; --accent-soft:rgba(168,50,31,.1); --gold:#8b6324; --mark:rgba(168,50,31,.11); --shadow:0 6px 22px rgba(60,40,10,.08);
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
html { background: var(--bg); }
body { background: var(--paper), var(--bg); background-attachment: fixed; color: var(--fg); font-family: var(--font-body); }
[data-theme="ink"] h1, [data-theme="ink"] h2, [data-theme="ink"] h3 { font-weight: 600; letter-spacing: .02em; }
.theme-toggle { display:inline-flex; align-items:center; gap:6px; border:1px solid var(--line); background:var(--card); color:var(--fg);
  border-radius:999px; padding:6px 12px; font:500 13px/1 ${SANS}; cursor:pointer; transition:border-color .15s, background-color .15s; }
.theme-toggle:hover { border-color: var(--accent); background: var(--card2); }
</style>
<script>(function(){var t,m=/[#&]theme=(light|dark|ink)/.exec(location.hash);try{if(m){t=m[1];localStorage.setItem("news-theme",t)}else{t=localStorage.getItem("news-theme")}}catch(e){t=m&&m[1]}if(!/^(light|dark|ink)$/.test(t||""))t=matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";document.documentElement.setAttribute("data-theme",t)})();</script>`;
}

/** The toggle button plus its script. Put it where the button should appear. */
export function themeToggle(): string {
  const themes = JSON.stringify(THEMES);
  return `<button id="theme-toggle" class="theme-toggle" type="button" title="切换配色：浅色 / 深色 / 水墨"></button>
<script>(function(){
  var T=${themes}, root=document.documentElement, btn=document.getElementById("theme-toggle");
  function cur(){return root.getAttribute("data-theme")||"light"}
  function show(){var t=T.find(function(x){return x.id===cur()})||T[0];btn.textContent=t.icon+" "+t.label}
  btn.addEventListener("click",function(){var i=T.findIndex(function(x){return x.id===cur()});var n=T[(i+1)%T.length].id;
    root.setAttribute("data-theme",n);try{localStorage.setItem("news-theme",n)}catch(e){}show();});
  document.addEventListener("click",function(e){var a=e.target.closest&&e.target.closest("a[href]");if(!a)return;
    var h=a.getAttribute("href");if(!h||/^(https?:|mailto:|#)/i.test(h)||!/\\.html(#.*)?$/i.test(h))return;
    a.setAttribute("href",h.replace(/#.*$/,"")+"#theme="+cur());},true);
  show();
})();</script>`;
}
