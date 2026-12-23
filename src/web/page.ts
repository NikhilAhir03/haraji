import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { build, stop } from 'esbuild';

const font = async (name: string) => (await readFile(new URL(`../../assets/${name}.woff2`, import.meta.url))).toString('base64');
const sha256 = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;

async function bundle(entry: string) {
  const out = await build({
    entryPoints: [new URL(entry, import.meta.url).pathname],
    bundle: true,
    minify: true,
    write: false,
    format: 'iife',
    target: 'es2020',
    charset: 'utf8',
  });
  return out.outputFiles[0]!.text.replaceAll('</script', '<\\/script');
}

/** The browser code, styles and fonts, prepared once when the server starts. */
export async function loadAssets() {
  const style = css(await font('teko-latin'), await font('teko-rupee'), await font('hind-vadodara-haraji'));
  const scripts = { live: await bundle('./client.ts'), sample: await bundle('./sample.ts') };
  /**
   * The browser will run this one script and this one style sheet, and nothing else: no other
   * script, no script from another site, no inline handler. So even if text from somewhere
   * slipped into the page, it could not run as code.
   */
  const csp = (script: string) =>
    [
      "default-src 'none'",
      `script-src ${sha256(script)}`,
      `style-src ${sha256(style)}`,
      'img-src data:',
      'font-src data:',
      "connect-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join('; ');
  await stop(); // esbuild keeps a helper process running. We are done with it, and small servers need the memory
  return { style, scripts, csp: csp(scripts.live) };
}
export type Assets = Awaited<ReturnType<typeof loadAssets>>;

const ICON = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#D62A1E"/><g transform="rotate(-8 32 60)"><rect x="27" y="38" width="10" height="24" rx="3" fill="#D9A866"/><rect x="10" y="6" width="44" height="36" rx="7" fill="#fff"/><path d="M22 14h5v20h-5zM32 14h5v20h-5z" fill="#000"/></g></svg>')}`;

/** `live` talks to the server. `sample` is one file that runs the same auction rules in the browser, against bots. */
export function renderPage(a: Assets, mode: 'live' | 'sample'): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#D62A1E">
<meta name="description" content="Haraji, a live auction room. Many people can bid in the same second and the result is still right.">
<title>Haraji</title>
<link rel="icon" href="${ICON}">
<style>${a.style}</style>
</head>
<body>
<header class="top">
  <p class="brand">Haraji <span lang="gu">હરાજી</span></p>
  <p id="mine" hidden>Your paddle <b id="mine-no"></b></p>
</header>
<p id="banner" class="banner" hidden></p>
<main>
  <div class="col">
    <section id="empty" hidden>
      <h1 id="empty-title"></h1>
      <p id="empty-text"></p>
    </section>
    <section id="block" aria-labelledby="title" hidden>
      <p id="lotno"></p>
      <h1 id="title"></h1>
      <p id="detail"></p>
      <div class="money">
        <p id="price-label"></p>
        <p id="price"></p>
      </div>
      <div class="who">
        <div id="paddle" class="paddle none" aria-hidden="true"><span class="board"><span id="paddle-no"></span><span id="paddle-tag" class="tag" hidden></span></span><span class="stick"></span></div>
        <div>
          <p id="leader"></p>
          <p id="clock" role="timer"><span id="time"></span> <span id="time-word"></span></p>
        </div>
      </div>
    </section>
    <section id="desk" aria-label="Your bid" hidden>
      <p id="status" class="status" role="status" hidden></p>
      <p id="note" role="alert" hidden></p>
      <div id="join-box" hidden>
        <button type="button" id="join" class="main">Get a paddle</button>
        <p>You need a paddle to bid. It is free and asks for no name, no phone number and no password.</p>
      </div>
      <form id="bid-form" novalidate hidden>
        <label id="limit-label" for="limit">Your highest price</label>
        <div class="stepper">
          <button type="button" id="less">−</button>
          <span class="amount"><span aria-hidden="true">₹</span><input id="limit" inputmode="numeric" autocomplete="off" maxlength="13" aria-describedby="help"></span>
          <button type="button" id="more">+</button>
        </div>
        <button id="send" class="main">Bid</button>
        <p id="help"></p>
      </form>
      <button type="button" id="next" class="main" hidden>Go to the next lot</button>
    </section>
  </div>
  <div class="col">
    <section id="feed-box" hidden>
      <h2>What happened</h2>
      <p id="feed-empty">Nothing yet. The first bid will show here.</p>
      <ol id="feed" aria-live="polite"></ol>
    </section>
    <section id="others" hidden>
      <h2>All lots</h2>
      <ul id="lots"></ul>
    </section>
  </div>
</main>
<footer>Haraji is a demonstration of live bidding. Nothing here is really for sale.</footer>
<script>${a.scripts[mode]}</script>
</body>
</html>`;
}

function css(teko: string, rupee: string, gujarati: string) {
  return `
@font-face{font-family:Teko;font-weight:600;font-display:swap;src:url(data:font/woff2;base64,${teko}) format("woff2");unicode-range:U+20-7E}
@font-face{font-family:Teko;font-weight:600;font-display:swap;src:url(data:font/woff2;base64,${rupee}) format("woff2");unicode-range:U+20B9}
@font-face{font-family:"Hind Vadodara";font-weight:600;font-display:swap;src:url(data:font/woff2;base64,${gujarati}) format("woff2");unicode-range:U+0A80-0AFF}
:root{--red:#D62A1E;--deep:#A31B12;--wood:#D9A866;--yellow:#FFD400;--green:#0B6B3A;--loud:Teko,"Arial Narrow",Impact,sans-serif;--body:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
*{box-sizing:border-box}
[hidden]{display:none!important}
html{background:var(--red);color:#fff;font:400 1rem/1.5 var(--body);-webkit-text-size-adjust:100%}
body{margin:0;min-height:100vh;display:flex;flex-direction:column}
p,h1,h2,ol,ul{margin:0;padding:0}
ol,ul{list-style:none}
:focus-visible{outline:3px solid #fff;outline-offset:3px}

.top{display:flex;justify-content:space-between;align-items:center;gap:1rem;padding:.6rem 1rem .2rem}
.brand{font:600 2rem/1 var(--loud);padding-top:.2em}
.brand span{font:600 1.15rem/1 "Hind Vadodara",var(--body);margin-left:.35rem}
#mine{display:flex;align-items:center;gap:.5rem;font-weight:600}
#mine b{display:grid;place-items:center;min-width:2.4rem;height:2.4rem;padding:.2em .35rem 0;background:#fff;color:#000;border-radius:.4rem;font:600 1.7rem/1 var(--loud)}
.banner{background:#fff;color:#000;padding:.5rem 1rem;font-weight:600}
.banner.bad{background:#000;color:#fff}

main{flex:1;width:100%;max-width:74rem;margin:0 auto;padding:1rem 1rem 2rem}
#lotno{font-weight:700}
h1{font:600 clamp(2.4rem,8vw,3.6rem)/.92 var(--loud);margin:.15em 0 .1em;overflow-wrap:anywhere}
#detail{max-width:34rem}
.money{container-type:inline-size;margin-top:1.4rem}
#price-label{font-weight:700}
#price{font:600 4.6rem/.82 var(--loud);font-size:min(11.5rem,calc(100cqw / var(--w,4)));margin-top:.08em;white-space:nowrap}
#price.tick{animation:tick .35s ease-out}
@keyframes tick{from{transform:translateY(-.12em)}}

.who{display:flex;align-items:flex-start;gap:1.3rem;margin-top:.4rem;min-height:9.6rem}
.paddle{--s:6.2rem;flex:none;width:var(--s);margin-left:1.2rem;transform:rotate(-7deg);transform-origin:50% 100%}
.paddle .board{position:relative;display:grid;place-items:center;height:var(--s);overflow:hidden;background:#fff;color:#000;border-radius:.85rem;box-shadow:.4rem .4rem 0 var(--deep);font:600 3rem/1 var(--loud);font-size:calc(var(--s) * 1.56 / var(--digits,2));padding-top:.1em}
.paddle .tag{position:absolute;inset:auto 0 0;background:#000;color:#fff;font:700 .8rem/1.55 var(--body);text-align:center}
.paddle.you .tag{background:var(--green)}
.paddle .stick{display:block;width:1.05rem;height:3.1rem;margin:0 auto;background:var(--wood);border-radius:0 0 .5rem .5rem;box-shadow:.4rem .4rem 0 var(--deep)}
.paddle.none .board,.paddle.none .stick{background:none;box-shadow:none;border:.14rem dashed #fff}
.paddle.none .stick{border-top:0}
.paddle.up{animation:up .5s cubic-bezier(.2,1.5,.4,1)}
@keyframes up{from{transform:translateY(45%) rotate(-30deg)}}
#leader{font:600 2.1rem/1 var(--loud);margin-top:.9rem}
#clock{display:inline-block;margin-top:.5rem;font-weight:700}
#time{font:600 2.9rem/1 var(--loud);vertical-align:-.12em;margin-right:.15rem}
#time .d{display:inline-block;width:.5em;text-align:center}
.late #clock{background:var(--yellow);color:#000;padding:.15rem .6rem .1rem;border-radius:.25rem}

#desk{background:#000;margin:1.4rem -1rem 0;padding:1.1rem 1rem 1.3rem}
.status{font:600 1.9rem/1.05 var(--loud);margin-bottom:.6rem}
.status.good{display:inline-block;background:var(--green);padding:.35rem .7rem .15rem;border-radius:.25rem}
#note{font-weight:700;margin-bottom:.7rem}
#desk label{display:block;font-weight:700;margin-bottom:.35rem}
.stepper{display:flex;gap:.5rem}
.stepper button{flex:none;width:3.4rem;height:3.4rem;background:#000;color:#fff;border:2px solid #fff;border-radius:.25rem;font:400 2rem/1 var(--body);cursor:pointer}
.stepper button:disabled{opacity:.4;cursor:default}
.amount{flex:1;min-width:0;display:flex;align-items:center;background:#fff;color:#000;border-radius:.25rem;padding:.25rem .7rem 0;font:600 2.3rem/1 var(--loud)}
.amount input{flex:1;min-width:0;width:100%;height:3.15rem;border:0;background:none;color:inherit;font:inherit;padding:0 0 0 .15rem}
.amount input:focus{outline:0}
.amount:focus-within{outline:3px solid #fff;outline-offset:3px}
button.main{display:block;width:100%;min-height:3.6rem;margin-top:.7rem;padding:.55rem 1rem .3rem;background:#fff;color:#000;border:0;border-radius:.25rem;font:600 1.9rem/1 var(--loud);cursor:pointer}
button.main:disabled{opacity:.55;cursor:default}
.late #send{background:var(--yellow)}
#help,#join-box p{margin-top:.7rem;color:#d6d6d6}
#join-box .main{margin-top:0}

h2{font:600 1.8rem/1 var(--loud);margin:2rem 0 .4rem}
#feed li{display:grid;grid-template-columns:4.6rem 1fr;gap:.5rem;padding:.5rem 0;border-top:1px solid rgba(255,255,255,.45)}
#feed time{font-variant-numeric:tabular-nums}
#feed .mine{font-weight:700}
#lots a{display:grid;grid-template:"title price" auto "sub left" auto / 1fr auto;column-gap:1rem;align-items:baseline;padding:.6rem 0 .55rem .75rem;border-top:1px solid rgba(255,255,255,.45);border-left:.3rem solid transparent;margin-left:-.75rem;color:inherit;text-decoration:none}
#lots a[aria-current]{border-left-color:#fff}
#lots a:hover b{text-decoration:underline}
#lots b{grid-area:title}
#lots .sub{grid-area:sub}
#lots strong{grid-area:price;font:600 1.75rem/1 var(--loud);text-align:right}
#lots .left{grid-area:left;text-align:right;font-variant-numeric:tabular-nums}
#lots .over strong,#lots .over b{font-weight:400}
footer{padding:1rem;border-top:1px solid rgba(255,255,255,.45)}

@media (min-width:60rem){
  main{display:grid;grid-template-columns:minmax(0,7fr) minmax(0,5fr);gap:0 4rem;padding-top:1.5rem}
  #desk{margin:1.6rem 0 0;padding:1.4rem;border-radius:.4rem;max-width:34rem}
  #feed-box h2{margin-top:.3rem}
  .paddle{--s:7.4rem}
  .who{min-height:11.4rem;gap:2rem}
  .top,footer{padding-left:max(1rem,calc((100vw - 72rem) / 2));padding-right:max(1rem,calc((100vw - 72rem) / 2))}
}
@media (prefers-reduced-motion:reduce){.paddle.up,#price.tick{animation:none}}
`;
}
