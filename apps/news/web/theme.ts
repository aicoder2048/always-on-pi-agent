export const THEMES = [
  { id: "light", icon: "☀️", label: "浅色" },
  { id: "dark", icon: "🌙", label: "深色" },
  { id: "ink", icon: "🖌️", label: "水墨" },
] as const;

const SANS = `-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Segoe UI", sans-serif`;
const SERIF = `"Songti SC", "STSong", "Noto Serif SC", "Source Han Serif SC", serif`;
const KAI = `"Kaiti SC", "STKaiti", "KaiTi", "Songti SC", serif`;

const LIGHT = `
  --bg:#f6f5f2; --paper:none; --card:#ffffff; --card2:#faf9f7; --fg:#1d1d1f; --muted:#6b6b72; --line:#e6e3dd;
  --accent:#2f6fde; --accent-fg:#ffffff; --mark:rgba(47,111,222,.12); --shadow:0 8px 28px rgba(0,0,0,.07);
  --font-body:${SANS}; --font-head:${SANS}; --l:42%; --s:68%; --soft:95%;`;
const DARK = `
  --bg:#0f1012; --paper:none; --card:#18191c; --card2:#1d1e22; --fg:#ececf1; --muted:#9b9ca4; --line:#2a2b31;
  --accent:#7ea6ff; --accent-fg:#0f1012; --mark:rgba(126,166,255,.16); --shadow:0 8px 28px rgba(0,0,0,.45);
  --font-body:${SANS}; --font-head:${SANS}; --l:70%; --s:60%; --soft:17%;`;
const INK = `
  --bg:#f1ebdd;
  --paper:radial-gradient(ellipse 70% 45% at 8% -5%, rgba(20,20,20,.10), transparent 60%),
          radial-gradient(ellipse 50% 35% at 105% 105%, rgba(20,20,20,.08), transparent 60%),
          radial-gradient(ellipse 30% 20% at 85% 10%, rgba(20,20,20,.04), transparent 70%);
  --card:rgba(255,252,244,.72); --card2:rgba(255,252,244,.5); --fg:#1a1a18; --muted:#5f5a50; --line:#d6ccb8;
  --accent:#a8321f; --accent-fg:#fff8ee; --mark:rgba(168,50,31,.10); --shadow:0 6px 22px rgba(60,40,10,.08);
  --font-body:${SERIF}; --font-head:${KAI}; --l:34%; --s:22%; --soft:91%;`;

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
  border-radius:999px; padding:6px 12px; font:500 13px/1 ${SANS}; cursor:pointer; }
.theme-toggle:hover { border-color: var(--accent); }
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
