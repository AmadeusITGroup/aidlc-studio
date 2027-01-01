/**
 * Webview assets for the Agent Office, kept as strings so no static files need resolving.
 * The script must not contain backticks or dollar-brace sequences (it lives in a template literal).
 *
 * Layout is responsive: the office is laid out for the current panel width (wide = workspace
 * with a side column; narrower = stacked zones with 4, 3 or 2 desk columns) and rebuilt when
 * the panel is resized across a breakpoint. Everything is computed from one layout object, so
 * no zone or desk can overflow its container.
 */

export const agentOfficeStyles = String.raw`
:root{--floor1:#2b2e38;--floor2:#23252d;--zone:#ffffff;--desk:#5c4d3f;--label:#aab0c0;--ok:#4cc38a;--bad:#ef6b6b;--warn:#f2b84b}
body.vscode-light{--floor1:#eceef3;--floor2:#e2e5ec;--zone:#000000;--desk:#b79a7c;--label:#4b5060}
*{box-sizing:border-box}
html,body{height:100%}
body{margin:0;display:flex;flex-direction:column;overflow:hidden;background:var(--vscode-editor-background);color:var(--vscode-foreground);font:13px var(--vscode-font-family,'Segoe UI',system-ui,sans-serif)}
.top{display:flex;align-items:center;flex-wrap:wrap;gap:8px 12px;padding:8px 14px;background:var(--vscode-sideBar-background,var(--vscode-editor-background));border-bottom:1px solid var(--vscode-panel-border,#444)}
.top b{font-size:14px;white-space:nowrap}
.pill{flex-shrink:0;padding:2px 9px;border-radius:999px;border:1px solid var(--vscode-panel-border,#444);color:var(--vscode-descriptionForeground);white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis}
.pill.live{color:var(--ok)}
.pill.live:before{content:"";display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--ok);margin-right:6px;animation:p 1.4s infinite}
.pill.live.stale{color:var(--vscode-descriptionForeground)}.pill.live.stale:before{background:var(--vscode-descriptionForeground);animation:none}
@keyframes p{50%{opacity:.25}}
#intent{flex-shrink:1;min-width:60px}
.prog{flex:1 1 160px;display:flex;gap:3px;align-items:center;min-width:120px}
.prog i{flex:1;height:6px;border-radius:3px;background:var(--vscode-panel-border,#444)}
.prog i.wait{background:var(--warn);animation:p 1.2s infinite}
.prog i.done{background:var(--ok)}.prog i.cur{background:var(--vscode-focusBorder,#6ea8fe);animation:p 1.2s infinite}
.banner{display:flex;align-items:center;gap:6px 10px;flex-wrap:wrap;padding:8px 14px;border-bottom:1px solid var(--vscode-panel-border,#444);background:rgba(242,184,75,.14);border-left:4px solid var(--warn)}
.banner[hidden]{display:none}
.banner.done{background:rgba(76,195,138,.14);border-left-color:var(--ok)}
.banner .q{font-weight:600}
.banner .opt{padding:1px 8px;border-radius:999px;border:1px solid var(--warn);font-size:12px}
.banner .hint{color:var(--vscode-descriptionForeground);margin-left:auto}
.main{flex:1;min-height:0;display:flex}
.stage{flex:1;min-width:0;min-height:0;padding:12px;position:relative;display:flex;align-items:center;justify-content:center}
svg{width:100%;height:100%;display:block}
.stage.scroll{overflow-y:auto;align-items:flex-start}
.stage.scroll svg{height:auto;margin:0 auto}
.empty{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:var(--vscode-descriptionForeground);text-align:center;padding:30px}
.empty[hidden]{display:none}
.feed{width:290px;flex-shrink:0;display:flex;flex-direction:column;min-height:0;border-left:1px solid var(--vscode-panel-border,#444);background:var(--vscode-sideBar-background,var(--vscode-editor-background))}
.feed h4{margin:0;padding:10px 14px;border-bottom:1px solid var(--vscode-panel-border,#444);font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:var(--vscode-descriptionForeground)}
#log{flex:1;min-height:0;overflow:auto;padding:6px 14px}
.ev{padding:7px 0;border-bottom:1px dashed var(--vscode-panel-border,#444);animation:in .4s;overflow-wrap:anywhere}
.ev small{color:var(--vscode-descriptionForeground);display:block}
.ev .dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px}
@keyframes in{from{opacity:0;transform:translateY(-6px)}}
/* Narrow panels: feed moves under the office instead of disappearing. */
@media (max-width:900px){
  .main{flex-direction:column}
  .stage{flex:1 1 60%}
  .feed{width:auto;flex:0 0 34%;border-left:none;border-top:1px solid var(--vscode-panel-border,#444)}
}
@media (max-width:620px){
  #last,#clock{display:none}
  .banner .hint{margin-left:0}
  .stage{padding:6px}
}
.av{transition:transform 1.4s cubic-bezier(.5,0,.2,1)}
.bob{animation:bob 1.1s ease-in-out infinite}@keyframes bob{50%{transform:translateY(-2px)}}
.bubble{transition:opacity .3s}
.glow{animation:glow 1.6s ease-in-out infinite}@keyframes glow{50%{opacity:.35}}
text{font-family:var(--vscode-font-family,'Segoe UI',system-ui,sans-serif)}
button{background:var(--vscode-button-secondaryBackground,transparent);color:var(--vscode-button-secondaryForeground,inherit);border:1px solid var(--vscode-panel-border,#444);border-radius:6px;padding:3px 9px;cursor:pointer}
@media (prefers-reduced-motion:reduce){.av{transition:none}.bob,.glow{animation:none}}
`;

export const agentOfficeScript = String.raw`
(function(){
var vscode = acquireVsCodeApi();
var NS = 'http://www.w3.org/2000/svg';
var svg = document.getElementById('svg');
var stageEl = document.querySelector('.stage');
var logEl = document.getElementById('log');
var emptyEl = document.getElementById('empty');
function el(tag, attrs, parent){ var e = document.createElementNS(NS, tag); for (var k in attrs){ e.setAttribute(k, attrs[k]); } if (parent){ parent.appendChild(e); } return e; }

var SKIN = ['#f1c9a5','#e7b48f','#d9a57f','#a9745a'];
var HAIR = ['#3b2a20','#222','#5a3a1a','#111','#7a2f5e','#6b6b6b','#8a5a2b'];
function pick(arr, id){ var h = 0; for (var i = 0; i < id.length; i++){ h = (h * 31 + id.charCodeAt(i)) >>> 0; } return arr[h % arr.length]; }

var DESK_W = 100, CELL_W = 130, ROW_H = 135;
var rosterKey = '', layoutMode = '';
var agents = {};
var spots = {desk:{}, lounge:{}, meet:{}, human:{x:0,y:0}};
var L = null;         // current layout
var hring = null, hq = null;
var seen = {};
var firstSnapshot = true;
var clockStart = null;
var lastSnap = null;
var curIntent = null;

function clear(n){ while (n.firstChild){ n.removeChild(n.firstChild); } }

// ---------------------------------------------------------------- layout
var MODES = ['wide', 'stack4', 'stack3', 'stack2'];
var MIN_FIT = 0.68;   // below this the whole office is too small to read, so scroll instead
/**
 * Picks the layout that shows the whole office largest in the available box. If even the best
 * fit is too small to read, picks the widest layout that fits the width and lets it scroll.
 * Returns e.g. "wide:fit" or "stack3:scroll".
 */
function chooseMode(n){
  var cw = Math.max(200, stageEl.clientWidth - 8), ch = Math.max(200, stageEl.clientHeight - 8);
  var best = null, bestScale = 0;
  MODES.forEach(function(m){
    var l = computeLayout(n, m);
    var s = Math.min(cw / l.W, ch / l.H);
    if (s > bestScale + 0.02){ best = m; bestScale = s; }
  });
  if (bestScale >= MIN_FIT){ return best + ':fit'; }
  for (var i = 0; i < MODES.length; i++){
    if (cw / computeLayout(n, MODES[i]).W >= 0.78){ return MODES[i] + ':scroll'; }
  }
  return 'stack2:scroll';
}

function computeLayout(n, mode){
  var cols = mode === 'stack3' ? 3 : mode === 'stack2' ? 2 : 4;
  var rows = Math.max(1, Math.ceil(n / cols));
  var wsW = cols * CELL_W + 10;                  // 20 padding each side, 30 gap absorbed in CELL_W
  var wsH = 50 + rows * ROW_H + 10;
  var ws = {x:30, y:30, w:wsW, h:wsH};
  var W, meet, you, topBottom;
  var YOU_H = 165;
  if (mode === 'wide'){
    var sideX = ws.x + ws.w + 20, sideW = 360;
    W = sideX + sideW + 30;
    meet = {x:sideX, y:30, w:sideW, h:230};
    you = {x:sideX, y:meet.y + meet.h + 20, w:sideW, h:YOU_H};
    topBottom = Math.max(ws.y + ws.h, you.y + you.h);
    ws.h = topBottom - ws.y;
  } else {
    W = ws.x + ws.w + 30;
    var rowY = ws.y + ws.h + 20;
    if (mode === 'stack4'){
      you = {x:30, y:rowY, w:230, h:YOU_H + 25};
      meet = {x:you.x + you.w + 20, y:rowY, w:ws.w - you.w - 20, h:YOU_H + 25};
      topBottom = rowY + meet.h;
    } else {
      meet = {x:30, y:rowY, w:ws.w, h:190};
      you = {x:30, y:meet.y + meet.h + 20, w:ws.w, h:YOU_H};
      topBottom = you.y + you.h;
    }
  }
  var lounge = {x:30, y:topBottom + 20, w:W - 60, h:0};
  var sofa = lounge.w >= 700, coffee = lounge.w >= 480;
  var lStart = lounge.x + (sofa ? 290 : 48);
  var lEnd = lounge.x + lounge.w - (coffee ? 96 : 40);
  var perRow = Math.max(1, Math.floor((lEnd - lStart) / 76) + 1);
  var lRows = Math.max(1, Math.ceil(n / perRow));
  lounge.h = Math.max(150, 56 + lRows * 88 + 14);
  var H = lounge.y + lounge.h + 20;
  return {mode:mode, W:W, H:H, cols:cols, ws:ws, meet:meet, you:you, lounge:lounge,
          sofa:sofa, coffee:coffee, lStart:lStart, perRow:perRow};
}

function zone(z, label){
  el('rect', {x:z.x, y:z.y, width:z.w, height:z.h, rx:14, fill:'var(--zone)', 'fill-opacity':0.04, stroke:'var(--zone)', 'stroke-opacity':0.1, 'stroke-dasharray':'4 5'}, svg);
  var t = el('text', {x:z.x + 12, y:z.y + 20, fill:'var(--label)', 'font-size':11, 'letter-spacing':'.08em'}, svg);
  t.textContent = label.toUpperCase();
}

function plant(x, y){
  el('rect', {x:x-9, y:y-4, width:18, height:16, rx:4, fill:'#7a5a3a'}, svg);
  [-12, 0, 12].forEach(function(d){ el('ellipse', {cx:x+d, cy:y-12, rx:8, ry:14, fill:'#3e9b6a', transform:'rotate(' + (d*2) + ' ' + (x+d) + ' ' + y + ')'}, svg); });
}

function buildScene(list){
  var choice = chooseMode(list.length), mode = choice.split(':')[0], scroll = choice.split(':')[1] === 'scroll';
  clear(svg); agents = {}; spots = {desk:{}, lounge:{}, meet:{}, human:{x:0,y:0}};
  L = computeLayout(list.length, mode);
  layoutMode = choice;
  svg.setAttribute('viewBox', '0 0 ' + L.W + ' ' + L.H);
  // Never zoom past 1.25x; in scroll mode the width drives the size and the height follows.
  stageEl.classList.toggle('scroll', scroll);
  svg.style.maxWidth = Math.round(L.W * (scroll ? 1.05 : 1.25)) + 'px';
  svg.style.maxHeight = scroll ? '' : Math.round(L.H * 1.25) + 'px';

  var defs = el('defs', {}, svg);
  var fl = el('linearGradient', {id:'floor', x1:0, y1:0, x2:0, y2:1}, defs);
  el('stop', {offset:0, style:'stop-color:var(--floor1)'}, fl); el('stop', {offset:1, style:'stop-color:var(--floor2)'}, fl);
  var gl = el('linearGradient', {id:'glass', x1:0, y1:0, x2:1, y2:1}, defs);
  el('stop', {offset:0, 'stop-color':'#8fc7ff', 'stop-opacity':0.22}, gl); el('stop', {offset:1, 'stop-color':'#8fc7ff', 'stop-opacity':0.06}, gl);
  var sh = el('filter', {id:'sh', x:'-20%', y:'-20%', width:'140%', height:'150%'}, defs);
  el('feDropShadow', {dx:0, dy:3, stdDeviation:3, 'flood-opacity':0.35}, sh);

  el('rect', {x:10, y:10, width:L.W - 20, height:L.H - 20, rx:22, fill:'url(#floor)', stroke:'var(--zone)', 'stroke-opacity':0.12}, svg);
  zone(L.ws, 'Workspace');
  zone(L.meet, 'Meeting room');
  zone(L.you, 'You');
  zone(L.lounge, 'Lounge');

  // Meeting room: glass room below the label, table centred in it.
  var m = L.meet, gx = m.x + 20, gy = m.y + 36, gw = m.w - 40, gh = m.h - 56;
  el('rect', {x:gx, y:gy, width:gw, height:gh, rx:16, fill:'url(#glass)', stroke:'#8fc7ff', 'stroke-opacity':0.35}, svg);
  var cx = gx + gw / 2, cy = gy + gh / 2;
  el('ellipse', {cx:cx, cy:cy, rx:Math.min(110, gw / 2 - 30), ry:Math.min(42, gh / 2 - 26), fill:'#4a4f5e', filter:'url(#sh)'}, svg);
  var meetPerRow = Math.max(2, Math.floor((gw - 30) / 60));

  // Lounge furniture.
  var lz = L.lounge;
  if (L.sofa){
    el('rect', {x:lz.x + 30, y:lz.y + lz.h - 62, width:200, height:46, rx:18, fill:'#4b5a8a', filter:'url(#sh)'}, svg);
    el('rect', {x:lz.x + 40, y:lz.y + lz.h - 72, width:180, height:26, rx:12, fill:'#5b6ba0'}, svg);
  }
  if (L.coffee){
    el('circle', {cx:lz.x + lz.w - 50, cy:lz.y + 76, r:26, fill:'#5a4a3a', filter:'url(#sh)'}, svg);
    el('circle', {cx:lz.x + lz.w - 50, cy:lz.y + 76, r:20, fill:'#3b2f25'}, svg);
  }
  plant(40, L.H - 40); plant(L.W - 45, L.H - 40);
  if (L.mode === 'wide'){ plant(L.W - 45, 40); }

  // Your desk: right side of the "You" zone, low enough that a bubble above the agent
  // standing next to it stays clear of the zone label.
  var y0 = L.you, hx = y0.x + y0.w - 130, hy = y0.y + y0.h - 105;
  var hg = el('g', {transform:'translate(' + hx + ',' + hy + ')'}, svg);
  el('rect', {x:0, y:25, width:100, height:45, rx:10, fill:'var(--desk)', filter:'url(#sh)'}, hg);
  hring = el('rect', {x:-6, y:19, width:112, height:57, rx:14, fill:'none', stroke:'#f2b84b', 'stroke-width':2, opacity:0}, hg);
  var hl = el('text', {x:50, y:94, 'text-anchor':'middle', fill:'var(--label)', 'font-size':11}, hg); hl.textContent = 'Your desk';
  hq = el('text', {x:50, y:52, 'text-anchor':'middle', fill:'#f2b84b', 'font-size':11, 'font-weight':600}, hg);
  spots.human = {x:hx - 55, y:hy + 52};

  list.forEach(function(a, i){
    var col = i % L.cols, row = Math.floor(i / L.cols);
    var x = L.ws.x + 20 + col * CELL_W, y = L.ws.y + 45 + row * ROW_H;
    spots.desk[a.id] = {x:x + DESK_W / 2, y:y + 42};
    var g = el('g', {transform:'translate(' + x + ',' + y + ')'}, svg);
    el('rect', {x:0, y:28, width:DESK_W, height:50, rx:10, fill:'var(--desk)', filter:'url(#sh)'}, g);
    el('rect', {x:4, y:30, width:92, height:8, rx:4, fill:'#fff', 'fill-opacity':0.1}, g);
    el('rect', {x:30, y:6, width:42, height:28, rx:4, fill:'#11131a', stroke:'#444a5a'}, g);
    var mon = el('rect', {x:33, y:9, width:36, height:20, rx:2, fill:a.color, 'fill-opacity':0.15}, g);
    el('rect', {x:47, y:34, width:6, height:5, fill:'#444a5a'}, g);
    el('rect', {x:34, y:56, width:32, height:8, rx:3, fill:'#2a2d36'}, g);
    var lab = el('text', {x:50, y:100, 'text-anchor':'middle', fill:'var(--label)', 'font-size':11}, g);
    lab.textContent = a.name.length > 16 ? a.name.slice(0, 15) + '\u2026' : a.name;

    spots.lounge[a.id] = {x:L.lStart + (i % L.perRow) * 76, y:lz.y + 66 + Math.floor(i / L.perRow) * 88};
    var k = i % meetPerRow, r = Math.floor(i / meetPerRow) % 2;
    spots.meet[a.id] = {x:cx - (meetPerRow - 1) * 30 + k * 60, y:r ? cy + 28 : cy - 12};
    agents[a.id] = makeAvatar(a, mon);
  });
  rosterKey = list.map(function(a){ return a.id; }).join(',');
}

function makeAvatar(a, mon){
  var g = el('g', {'class':'av'}, svg);
  var b = el('g', {}, g);
  var skin = pick(SKIN, a.id), hair = pick(HAIR, a.id + 'h');
  el('ellipse', {cx:0, cy:26, rx:16, ry:5, fill:'#000', 'fill-opacity':0.25}, b);
  el('rect', {x:-14, y:0, width:28, height:28, rx:12, fill:a.color}, b);
  el('circle', {cx:0, cy:-8, r:12, fill:skin}, b);
  el('path', {d:'M-12,-10 Q-12,-24 0,-24 Q12,-24 12,-10 Q4,-16 -12,-10Z', fill:hair}, b);
  el('circle', {cx:-4, cy:-7, r:1.6, fill:'#222'}, b); el('circle', {cx:4, cy:-7, r:1.6, fill:'#222'}, b);
  var mouth = el('path', {d:'M-3,-2 Q0,1 3,-2', stroke:'#7a3b2b', 'stroke-width':1.3, fill:'none', 'stroke-linecap':'round'}, b);
  var ring = el('circle', {cx:0, cy:8, r:26, fill:'none', stroke:a.color, 'stroke-width':2, opacity:0}, b);
  var badge = el('g', {opacity:0}, g);
  var bub = el('g', {'class':'bubble', opacity:0}, g);
  var tag = el('text', {x:0, y:46, 'text-anchor':'middle', 'font-size':10, fill:'var(--label)'}, g);
  tag.textContent = a.name.length > 14 ? a.name.slice(0, 13) + '\u2026' : a.name;
  var tip = el('title', {}, g); tip.textContent = a.name;
  return {id:a.id, name:a.name, color:a.color, g:g, body:b, ring:ring, mouth:mouth, bub:bub, badge:badge, mon:mon, tip:tip, tag:tag, bt:null, vt:null, state:'idle', pos:null, bubbleText:null};
}

function place(o, p){
  var first = !o.pos;
  o.pos = p;
  if (first){ o.g.style.transition = 'none'; }
  o.g.style.transform = 'translate(' + p.x + 'px,' + p.y + 'px)';
  if (first){ o.g.getBoundingClientRect(); o.g.style.transition = ''; }
  if (o.bubbleText){ drawBubble(o, o.bubbleText); }
}

function setActive(o, on, level){
  var soft = on && level === 'soft';
  o.ring.setAttribute('opacity', on ? (soft ? 0.35 : 0.9) : 0);
  o.ring.setAttribute('stroke-dasharray', soft ? '4 4' : '');
  if (on && !soft){ o.ring.setAttribute('class', 'glow'); o.body.setAttribute('class', 'bob'); } else { o.ring.removeAttribute('class'); o.body.removeAttribute('class'); }
  o.mon.setAttribute('fill-opacity', on ? (soft ? 0.4 : 0.75) : 0.15);
  o.mouth.setAttribute('d', on ? 'M-3,-3 Q0,2 3,-3' : 'M-3,-2 Q0,1 3,-2');
}
var STATE_LABEL = {idle:'idle', active:'working', support:'supporting this stage', meeting:'in review', human:'waiting for you'};

/** Draws the speech bubble, shifted sideways so it never leaves the office floor. */
function drawBubble(o, text){
  var g = o.bub; clear(g);
  var t = String(text); if (t.length > 46){ t = t.slice(0, 45) + '\u2026'; }
  var w = Math.max(60, Math.min(300, t.length * 6.4 + 22));
  var dx = 0;
  if (L && o.pos){
    var left = o.pos.x - w / 2, right = o.pos.x + w / 2;
    if (left < 16){ dx = 16 - left; } else if (right > L.W - 16){ dx = (L.W - 16) - right; }
  }
  el('rect', {x:-w/2 + dx, y:-78, width:w, height:26, rx:10, fill:'#fff', filter:'url(#sh)'}, g);
  el('path', {d:'M-5,-52 L0,-44 L5,-52Z', fill:'#fff'}, g);
  var tx = el('text', {x:dx, y:-61, 'text-anchor':'middle', 'font-size':11, fill:'#22252d'}, g); tx.textContent = t;
}
function say(o, text, ms){
  o.bubbleText = text;
  drawBubble(o, text);
  o.bub.setAttribute('opacity', 1);
  clearTimeout(o.bt);
  if (ms){ o.bt = setTimeout(function(){ o.bub.setAttribute('opacity', 0); o.bubbleText = null; }, ms); }
}
function hideBubble(o){ clearTimeout(o.bt); o.bubbleText = null; o.bub.setAttribute('opacity', 0); }

function showVerdict(o, v){
  var g = o.badge; clear(g);
  if (!v){ g.setAttribute('opacity', 0); return; }
  var ok = v === 'READY';
  el('circle', {cx:20, cy:-26, r:10, fill:ok ? '#4cc38a' : '#ef6b6b'}, g);
  var t = el('text', {x:20, y:-22, 'text-anchor':'middle', 'font-size':12, 'font-weight':700, fill:'#fff'}, g); t.textContent = ok ? '\u2713' : '!';
  g.setAttribute('opacity', 1);
}

function targetFor(o, a){
  if (a.state === 'active' || a.state === 'support') { return spots.desk[o.id]; }
  if (a.state === 'meeting') { return spots.meet[o.id]; }
  if (a.state === 'human') { return spots.human; }
  return spots.lounge[o.id];
}

function applyAgents(list){
  list.forEach(function(a){
    var o = agents[a.id]; if (!o) { return; }
    if (o.transient) { return; }
    o.state = a.state;
    place(o, targetFor(o, a));
    setActive(o, a.state !== 'idle', a.state === 'support' ? 'soft' : 'full');
    if (a.bubble){ say(o, a.bubble, 0); } else { hideBubble(o); }
    showVerdict(o, a.verdict);
    var short = a.name.length > 14 ? a.name.slice(0, 13) + '\u2026' : a.name;
    o.tag.textContent = a.verdict ? short + (a.verdict === 'READY' ? ' \u00b7 review \u2713' : ' \u00b7 review !') : short;
    o.tag.setAttribute('fill', a.verdict === 'READY' ? '#4cc38a' : a.verdict === 'NOT-READY' ? '#ef6b6b' : 'var(--label)');
    o.tag.setAttribute('opacity', (a.state === 'active' || a.state === 'support') && !a.verdict ? 0 : 1);
    if (a.note){ o.tip.textContent = a.name + ' \u2014 ' + a.note; return; }
    o.tip.textContent = a.name + ' \u2014 ' + (STATE_LABEL[a.state] || a.state) + (a.bubble ? ': ' + a.bubble : '');
  });
}

function applyWaiting(w, snap){
  var banner = document.getElementById('banner');
  clear(banner); banner.className = 'banner';
  if (w){
    hring.setAttribute('opacity', 1); hring.setAttribute('class', 'glow');
    hq.textContent = w.kind === 'approval' ? 'needs approval' : 'needs your answer';
    var icon = document.createElement('span'); icon.textContent = w.kind === 'approval' ? '\u270b' : '\u2753';
    var q = document.createElement('span'); q.className = 'q';
    q.textContent = (w.kind === 'approval' ? 'Waiting for your approval' : 'Waiting for your answer') + ' \u00b7 ' + w.stageName;
    var t = document.createElement('span'); t.textContent = w.kind === 'approval' ? '' : w.text;
    banner.appendChild(icon); banner.appendChild(q); if (t.textContent){ banner.appendChild(t); }
    (w.options || []).forEach(function(op){ var s = document.createElement('span'); s.className = 'opt'; s.textContent = op; banner.appendChild(s); });
    var h = document.createElement('span'); h.className = 'hint'; h.textContent = 'Reply in chat' + (w.since ? ' \u00b7 waiting since ' + fmtTime(w.since) : '');
    banner.appendChild(h);
    banner.hidden = false;
  } else if (snap.completed){
    hring.setAttribute('opacity', 0); hring.removeAttribute('class'); hq.textContent = '';
    banner.className = 'banner done'; banner.textContent = '\u2714 Workflow complete'; banner.hidden = false;
  } else {
    hring.setAttribute('opacity', 0); hring.removeAttribute('class'); hq.textContent = '';
    banner.hidden = true;
  }
}

function fmtTime(ts){ var d = new Date(ts); return isNaN(d.getTime()) ? ts : d.toLocaleTimeString(); }

/** Re-renders the whole feed newest-first from the snapshot (which is oldest-first). */
function renderFeed(items, freshKeys){
  clear(logEl);
  for (var i = items.length - 1; i >= 0; i--){
    logEl.appendChild(feedRow(items[i], !!freshKeys[items[i].key]));
  }
}

function feedRow(item, animate){
  var d = document.createElement('div'); d.className = 'ev';
  var dot = document.createElement('span'); dot.className = 'dot'; dot.style.background = item.color;
  d.appendChild(dot); d.appendChild(document.createTextNode(item.title));
  var s = document.createElement('small');
  var parts = [fmtTime(item.ts)]; if (item.sub){ parts.push(item.sub); }
  s.textContent = parts.join(' \u00b7 '); d.appendChild(s);
  if (item.message){ var m = document.createElement('small'); m.textContent = item.message; d.appendChild(m); }
  if (!animate){ d.style.animation = 'none'; }
  return d;
}

function handOff(item){
  // A subagent finished: show it visiting the meeting room with its message, then return.
  var o = item.agentId ? agents[item.agentId] : null;
  if (!o || o.state !== 'idle' || o.transient){ return; }
  o.transient = true;
  place(o, spots.meet[o.id]);
  setActive(o, true, 'full');
  say(o, item.message || 'Finished', 5000);
  clearTimeout(o.vt);
  o.vt = setTimeout(function(){
    o.transient = false;
    var latest = lastSnap ? lastSnap.agents.filter(function(x){ return x.id === o.id; })[0] : null;
    if (latest){ applyAgents([latest]); } else { setActive(o, false); place(o, spots.lounge[o.id]); }
  }, 5200);
}

function renderTop(msg){
  document.getElementById('intent').textContent = msg.intent || 'no intent';
  document.getElementById('intent').title = msg.intent || '';
  var s = msg.snapshot;
  document.getElementById('phase').textContent = s.phase || '';
  document.getElementById('phase').hidden = !s.phase;
  var prog = document.getElementById('prog'); clear(prog);
  s.stages.forEach(function(st){
    var bar = document.createElement('i');
    bar.title = st.name + ' \u2014 ' + st.status.replace('-', ' ');
    if (st.status === 'completed'){ bar.className = 'done'; }
    else if (st.status === 'awaiting-approval'){ bar.className = 'wait'; }
    else if (st.slug === s.currentStage || st.status === 'active' || st.status === 'revising'){ bar.className = 'cur'; }
    prog.appendChild(bar);
  });
  clockStart = s.startedAt ? new Date(s.startedAt).getTime() : null;
  lastAt = s.lastActivityAt ? new Date(s.lastActivityAt).getTime() : null;
  isWaiting = !!s.waiting; isDone = !!s.completed;
}

var lastAt = null, isWaiting = false, isDone = false;
function ago(ms){
  var sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60){ return sec + 's'; }
  if (sec < 3600){ return Math.floor(sec / 60) + 'm'; }
  if (sec < 86400){ return Math.floor(sec / 3600) + 'h'; }
  return Math.floor(sec / 86400) + 'd';
}
function tickClock(){
  var c = document.getElementById('clock');
  if (!clockStart || isNaN(clockStart)){ c.textContent = '--:--'; }
  else {
    var sec = Math.max(0, Math.floor((Date.now() - clockStart) / 1000));
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    function p(n){ return (n < 10 ? '0' : '') + n; }
    c.textContent = h >= 24 ? 'started ' + new Date(clockStart).toLocaleDateString(undefined, {month:'short', day:'numeric'})
      : (h ? h + 'h ' : '') + p(m) + ':' + p(s);
  }
  var l = document.getElementById('last'), live = document.getElementById('live');
  if (!lastAt || isNaN(lastAt)){ l.textContent = 'no activity yet'; live.classList.add('stale'); return; }
  var idleMs = Date.now() - lastAt;
  l.textContent = 'last activity ' + ago(idleMs) + ' ago';
  var stale = isDone || (!isWaiting && idleMs > 10 * 60 * 1000);
  live.classList.toggle('stale', stale);
  live.textContent = isDone ? 'done' : stale ? 'idle' : isWaiting ? 'waiting' : 'live';
}
setInterval(tickClock, 1000);

/** Draws the office for the latest snapshot (rebuilding the scene if roster or layout changed). */
function renderOffice(){
  if (!lastSnap || !lastSnap.agents.length){ return; }
  var key = lastSnap.agents.map(function(a){ return a.id; }).join(',');
  if (key !== rosterKey || chooseMode(lastSnap.agents.length) !== layoutMode){ buildScene(lastSnap.agents); }
  applyAgents(lastSnap.agents);
  applyWaiting(lastSnap.waiting, lastSnap);
}

// Re-lay out when the panel crosses a width breakpoint.
var resizeTimer = null;
function onResize(){
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(function(){ if (lastSnap && lastSnap.agents.length && chooseMode(lastSnap.agents.length) !== layoutMode){ renderOffice(); } }, 120);
}
if (typeof ResizeObserver !== 'undefined'){ new ResizeObserver(onResize).observe(stageEl); }
else { window.addEventListener('resize', onResize); }

window.addEventListener('message', function(ev){
  var msg = ev.data;
  if (msg.type === 'empty'){
    emptyEl.hidden = false; emptyEl.textContent = msg.reason; svg.style.display = 'none';
    document.getElementById('banner').hidden = true;
    curIntent = null; seen = {}; firstSnapshot = true; rosterKey = ''; lastSnap = null; clear(logEl); lastAt = null; clockStart = null;
    document.getElementById('intent').textContent = 'no intent';
    return;
  }
  if (msg.type !== 'snapshot'){ return; }
  var snap = msg.snapshot;
  if (curIntent !== null && msg.intent !== curIntent){
    // A different intent became active: drop everything that belonged to the old one.
    seen = {}; firstSnapshot = true; rosterKey = ''; clear(logEl);
  }
  curIntent = msg.intent;
  lastSnap = snap;
  renderTop(msg);
  if (!snap.agents.length){
    emptyEl.hidden = false; emptyEl.textContent = 'No agents found yet for this intent.'; svg.style.display = 'none'; return;
  }
  emptyEl.hidden = true; svg.style.display = '';
  renderOffice();
  var fresh = [], freshKeys = {};
  snap.feed.forEach(function(item){ if (!seen[item.key]){ seen[item.key] = true; fresh.push(item); if (!firstSnapshot){ freshKeys[item.key] = true; } } });
  if (fresh.length || firstSnapshot){
    renderFeed(snap.feed, freshKeys);
    if (fresh.length){ logEl.scrollTop = 0; }
  }
  if (!firstSnapshot){
    fresh.forEach(function(item){ if (item.type === 'SUBAGENT_COMPLETED'){ handOff(item); } });
  }
  firstSnapshot = false;
  tickClock();
});

document.getElementById('refresh').addEventListener('click', function(){ vscode.postMessage({command:'refresh'}); });
vscode.postMessage({command:'ready'});
})();
`;
