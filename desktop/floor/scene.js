import { WebGLRenderer, Container, Sprite, Texture, Graphics, Ticker } from "pixi.js";
import outside from "../assets/building.png";
import inside from "../assets/line.png";
import { desc } from "./model.js";

const clamp = (x, l, h) => Math.max(l, Math.min(x, h));
const smooth = (t) => t * t * (3 - 2 * t);
const mix = (a, b, t) => a + (b - a) * t;
const cameraMix = (a, b, t) => ({
  x: mix(a.x, b.x, t),
  y: mix(a.y, b.y, t),
  z: mix(a.z, b.z, t),
});
const lineW = 430;
// Pack crates along the belt, adding an overflow row for busy stations.
const rowHeight = 38;
const lineHeight = (l) => 116 + rowHeight * Math.max(0, Math.ceil(l.tickets.length / 10) - 1);
const depth = (r) => r.lines.reduce((h, l) => h + lineHeight(l), 0);
const linePos = (r, line) => {
  const offset = depth(r) / 2 - r.lines.slice(0, line.idx + 1).reduce((h, l) => h + lineHeight(l), 0) + 58;
  return { x: r.x + offset * 0.26, y: r.y + offset - 12 };
};
function boxPos(t) {
  const o = linePos(t.repo, t.line);
  const x = t.slot * 32 - 110;
  return { x: o.x + x, y: o.y - 0.165 * x + (t.row ? 25 + (t.row - 1) * rowHeight : 11) };
}
async function load(url) {
  const img = new Image();
  img.src = url;
  await img.decode();
  if (url === outside && typeof createImageBitmap === "function") {
    try {
      return Texture.from(
        await createImageBitmap(img, {
          resizeWidth: 1024,
          resizeHeight: 512,
          resizeQuality: "high",
        }),
      );
    } catch {}
  }
  return Texture.from(img);
}
function boxTexture(color) {
  const cv = document.createElement("canvas");
  cv.width = 160;
  cv.height = 148;
  const g = cv.getContext("2d");
  function poly(fill, ...v) {
    g.fillStyle = fill;
    g.beginPath();
    for (let i = 0; i < v.length; i += 2) g.lineTo(v[i], v[i + 1]);
    g.closePath();
    g.fill();
    g.strokeStyle = "#160f0960";
    g.lineWidth = 2;
    g.stroke();
  }
  g.fillStyle = "#160e0aa0";
  g.beginPath();
  g.ellipse(80, 112, 78, 33, -0.1, 0, Math.PI * 2);
  g.fill();
  poly(color ? "#bd7219" : "#a88762", 6, 22, 51, 50, 51, 141, 6, 110);
  poly(color ? "#ffc244" : "#efdbc1", 51, 50, 154, 32, 154, 121, 51, 141);
  poly(color ? "#ffe19b" : "#ffedd7", 6, 22, 110, 4, 154, 32, 51, 50);
  poly("#b79564", 48, 14, 66, 11, 109, 40, 90, 44);
  poly("#8d673d", 90, 44, 109, 40, 109, 57, 90, 61);
  for (const [x, y] of [
    [7, 24],
    [7, 96],
    [45, 52],
    [45, 120],
    [139, 36],
    [139, 106],
  ]) {
    g.fillStyle = "#49372b";
    g.fillRect(x, y, 13, 12);
    g.fillStyle = "#f8efd5";
    g.fillRect(x + 4, y + 3, 4, 4);
  }
  return Texture.from(cv);
}
function pavement() {
  const g = new Graphics();
  for (let i = -100; i <= 100; i++) {
    for (const sign of [-1, 1]) g.moveTo(-3300, i * 20 + sign * 1666).lineTo(3300, i * 20 - sign * 1666);
  }
  g.stroke({ color: 0x473e36, alpha: 0.34, width: 1.55 });
  for (let i = -7; i <= 7; i++) {
    for (const sign of [-1, 1]) {
      const y = i * 414 + (sign < 0 ? 207 : 0);
      const way = () => g.moveTo(-3200, y + sign * 1615.61).lineTo(3200, y - sign * 1615.61);
      way().stroke({ color: 0x665145, width: 63, alpha: 0.48 });
      way().stroke({ color: 0x121010, width: 60 });
      way().stroke({ color: 0x282421, width: 49 });
      for (let j = -2200; j < 2200; j += 45)
        g.moveTo(j, y - (j * sign * 207) / 410).lineTo(j + 20, y - ((j + 20) * sign * 207) / 410);
      g.stroke({ color: 0xc38d48, alpha: 0.6, width: 2 });
    }
  }
  g.zIndex = -10;
  return g;
}
function sheet(name) {
  const d = document.createElement("button");
  d.className = "pin " + name;
  d.type = "button";
  return d;
}
function showAt(el, x, y) {
  const pos = "translate(" + Math.round(x) + "px," + Math.round(y) + "px) translate(-50%,-50%)";
  if (el.__pos !== pos) {
    el.style.transform = pos;
    el.__pos = pos;
  }
}
function sprite(tx, parent, x, y, w, z = 0) {
  const s = new Sprite(tx);
  s.anchor.set(0.5);
  s.position.set(x, y);
  s.scale.set(w / tx.width);
  s.zIndex = z;
  parent.addChild(s);
  return s;
}
const dist = (a, x, y) => Math.hypot((a.x - x) * 0.78, a.y - y);
export async function makeScene(host, pins, ui) {
  const renderer = new WebGLRenderer();
  const shell = new Container(),
    world = new Container(),
    estate = new Container(),
    factory = new Container();
  const [building, line] = await Promise.all([load(outside), load(inside)]);
  const resolution = Math.min(devicePixelRatio, 1.25);
  await renderer.init({
    width: host.clientWidth,
    height: host.clientHeight,
    resolution,
    autoDensity: true,
    antialias: false,
    background: 0x1e1b19,
    powerPreference: "low-power",
    eventMode: "none",
    eventFeatures: {
      click: false,
      move: false,
      wheel: false,
      globalMove: false,
    },
  });
  Ticker.system.stop();
  Ticker.shared.stop();
  const canvas = renderer.canvas;
  host.prepend(canvas);
  shell.addChild(world);
  world.addChild(estate, factory);
  let w = host.clientWidth,
    h = host.clientHeight;
  let cam = { x: 0, y: 0, z: 1 },
    chosen = null,
    selection = null,
    anim = null,
    raf = 0,
    eco = false;
  let detail = null,
    drag = null,
    stopped = false,
    prevUi = "";
  const destinations = [],
    objects = [],
    floorPins = [],
    boxes = new Map(),
    plain = boxTexture(false),
    gold = boxTexture(true);
  const bg = pavement();
  estate.addChild(bg);
  const publish = (message) => {
    const s = JSON.stringify(message);
    if (s !== prevUi) {
      ui.status(message);
      prevUi = s;
    }
  };
  let byDepth = [],
    bounds;
  function setData(repos) {
    for (const { p, node } of destinations) {
      p.remove();
      node.destroy();
    }
    destinations.length = 0;
    const first = !byDepth.length;
    byDepth = [...repos].sort((a, b) => a.y - b.y);
    for (const r of byDepth) {
      const size = 505 + (r.index % 3) * 26;
      const node = sprite(building, estate, r.x, r.y - 49, size);
      node.tint = r.wait ? 0xfff8ea : r.active ? 0xe9e5e0 : 0xb9b5b3;
      const p = sheet("repo" + (r.wait ? " attention" : ""));
      p.title = r.project?.repo || r.name;
      const name = document.createElement("b");
      name.textContent = r.name;
      const status = document.createElement("small");
      status.textContent = r.offline
        ? "Offline"
        : r.active
          ? r.active + " active"
          : r.tickets.length
            ? r.tickets.length + " open"
            : "Idle";
      if (r.wait) {
        const wait = document.createElement("em");
        wait.textContent = " · " + r.wait + " for you";
        status.append(wait);
      }
      p.append(name, status);
      p.onclick = () => goRepo(r);
      pins.append(p);
      destinations.push({ r, node, p, size });
    }
    const xs = repos.map((r) => r.x),
      ys = repos.map((r) => r.y);
    bounds = {
      x: (Math.min(...xs) + Math.max(...xs)) / 2,
      y: (Math.min(...ys) + Math.max(...ys)) / 2 - 75,
      width: Math.max(...xs) - Math.min(...xs) + 570,
      height: Math.max(...ys) - Math.min(...ys) + 395,
    };
    const prior = chosen;
    chosen = repos.find((r) => r.id === prior?.id) ?? null;
    if (selection) {
      selection = chosen?.tickets.find((t) => t.id === selection.id) ?? null;
      ui.ticket(selection);
    }
    if (first || (prior && !chosen)) {
      chosen = repos.length === 1 ? repos[0] : null;
      cam = chosen ? goalRepo(chosen) : mapGoal();
      anim = null;
    } else if (selection) {
      cam = goalTicket(selection);
      anim = null;
    } else if (chosen && prior) {
      cam = { ...cam, x: cam.x + chosen.x - prior.x, y: cam.y + chosen.y - prior.y };
    }
    redraw();
  }
  const nearest = (x, y) => byDepth.reduce((a, b) => (dist(a, x, y) < dist(b, x, y) ? a : b));
  const mapZoom = () => Math.min(deep() * 0.85, (w - 65) / bounds.width, (h - 88) / bounds.height);
  const mapGoal = () => ({ x: bounds.x, y: bounds.y, z: mapZoom() });
  const deep = () => Math.min(1.48, Math.min(w / 550, h / 405) * 0.96);
  const topZoom = (r) => Math.min(3, w / 575, (h - 84) / (depth(r) + 112));
  const goalRepo = (r) => ({
    x: r.x,
    y: r.y - 20,
    z: Math.max(deep() + 0.04, topZoom(r)),
  });
  const goalTicket = (t) => {
    const p = boxPos(t),
      z = Math.min(5.2, Math.max(deep() * 1.75, w / 270));
    return { x: p.x + (w > 700 ? 148 : 0) / z, y: p.y - 44 / z, z };
  };
  const insideRepo = () => cam.z >= deep();
  const pickAt = (sx, sy) => nearest(cam.x + (sx - w / 2) / cam.z, cam.y + (sy - h / 2) / cam.z);
  function mount(r) {
    if (detail === r) return;
    for (const p of floorPins) p.el.remove();
    floorPins.length = 0;
    objects.length = 0;
    boxes.clear();
    for (const child of factory.removeChildren()) child.destroy({ children: true });
    detail = r;
    if (!r) return;
    const pin = (el, x, y, t) => {
      pins.append(el);
      floorPins.push({ el, x, y, t });
      return el;
    };
    const grid = new Graphics();
    factory.addChild(grid);
    for (let j = -80; j <= 80; j++) {
      for (const sign of [-1, 1])
        grid.moveTo(r.x - 970, r.y + 12 * j + sign * 165).lineTo(r.x + 970, r.y + 12 * j - sign * 165);
    }
    grid.stroke({ width: 0.65, color: 0x493e34, alpha: 0.37 });
    for (const l of [...r.lines].reverse()) {
      const o = linePos(r, l);
      const belt = new Graphics();
      factory.addChild(belt);
      const ax = o.x - 160,
        ay = o.y + 69;
      for (let k = 0; k < 69; k++) {
        belt.moveTo(ax + k * 5, ay - k * 0.845).lineTo(ax + k * 5 + 2.7, ay - k * 0.845 - 0.46);
      }
      belt.stroke({ width: 0.9, color: 0xc69336, alpha: 0.68 });
      const machine = sprite(line, factory, o.x, o.y, lineW);
      objects.push({ machine, o, l });
      const label = pin(sheet("agent"), o.x - 145, o.y - 34);
      const code = document.createElement("small");
      code.textContent = "LINE " + String(l.idx + 1).padStart(2, "0");
      const agent = document.createElement("b");
      agent.textContent = l.name + " ↗";
      label.title = l.name;
      label.append(code, agent);
      label.onclick = () => goLine(r, l);
      for (const t of l.tickets) {
        const p = boxPos(t),
          width = t.wait ? 31 : t.active ? 28 : 20;
        const s = sprite(t.wait ? gold : plain, factory, p.x, p.y, width);
        if (!t.active && !t.wait) s.tint = 0xc6b7a9;
        const b = pin(sheet("box" + (t.wait ? " hold" : "")), p.x, p.y, t);
        b.setAttribute("aria-label", "#" + t.num + " " + t.title + " · " + desc(t));
        const number = document.createElement("span");
        number.textContent = "#" + t.num;
        b.title = b.getAttribute("aria-label");
        b.append(number);
        b.onclick = () => goTicket(t);
        boxes.set(t, { s, p, b, width });
      }
    }
  }
  function paint() {
    if (stopped || document.hidden || !byDepth.length) return;
    const isIn = insideRepo();
    if (isIn && !chosen) chosen = nearest(cam.x, cam.y);
    if (!isIn && !anim) chosen = null;
    const r = isIn ? chosen : null;
    mount(r);
    factory.visible = isIn;
    estate.visible = !isIn;
    world.scale.set(cam.z);
    world.position.set(w / 2 - cam.x * cam.z, h / 2 - cam.y * cam.z);
    const sx = (x) => w / 2 + (x - cam.x) * cam.z,
      sy = (y) => h / 2 + (y - cam.y) * cam.z;
    const visible = (x, y, px, py) => x >= -px && x < w + px && y >= -py && y < h + py;
    for (const { node, p, size, r: repo } of destinations) {
      const x = sx(repo.x),
        y = sy(repo.y - 49);
      node.visible = !isIn && visible(x, y, (size * cam.z) / 2, (size * cam.z) / 4);
      p.hidden = !node.visible;
      if (!node.visible) continue;
      const tiny = cam.z < 0.51;
      p.classList.toggle("tiny", tiny);
      let py = y - (tiny ? 0.17 : 0.22) * size * cam.z;
      if (!tiny && x < 300 && py < 109 && py > -65) py = 120;
      if (!tiny && x > w - 196 && py < 80 && py > -70) py = 94;
      if (!tiny && Math.abs(x - w / 2) < 246 && py > h - 68 && py < h + 50) py = h - 79;
      p.hidden = py < -12 || py > h + 10;
      showAt(p, x, py);
    }
    if (isIn) {
      for (const { machine, o } of objects) {
        machine.visible = visible(sx(o.x), sy(o.y), (lineW * cam.z) / 2, (lineW * cam.z) / 6);
      }
      for (const { el, x, y, t } of floorPins) {
        let px = sx(x),
          py = sy(y);
        if (t) {
          const { s, width } = boxes.get(t);
          px = sx(s.x);
          py = sy(s.y);
          const d = width * cam.z;
          s.visible = visible(px, py, d / 2, d / 2);
          el.hidden = !s.visible;
          if (s.visible) {
            const diam = Math.round(d);
            if (el.__diam !== diam) {
              el.__diam = diam;
              el.style.width = el.style.height = diam + "px";
              el.style.fontSize = clamp(Math.round(d * 0.246), 10, 23) + "px";
            }
            el.classList.toggle("numbered", d >= 42);
            el.classList.toggle("selected", t === selection);
          }
        } else el.hidden = !visible(px, py, 80, 40);
        if (!el.hidden) showAt(el, px, py);
      }
    }
    renderer.render({ container: shell });
    publish({ repo: r?.id ?? null, detail: isIn });
  }
  function redraw() {
    if (!raf && !stopped && !document.hidden) raf = requestAnimationFrame(frame);
  }
  function frame(now) {
    raf = 0;
    if (stopped || document.hidden) return;
    if (anim) {
      const f = clamp((now - anim.t) / anim.d, 0, 1);
      cam = cameraMix(anim.a, anim.b, smooth(f));
      if (f >= 1) anim = null;
    }
    paint();
    if (anim) redraw();
  }
  const clearSelection = () => {
    selection = null;
    ui.ticket(null);
  };
  function fly(b, t) {
    selection = t || null;
    ui.ticket(selection);
    if (eco || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      cam = b;
      anim = null;
    } else anim = { a: cam, b, t: performance.now(), d: 380 };
    redraw();
  }
  function goRepo(r) {
    chosen = r;
    fly(goalRepo(r));
  }
  function goLine(r, l) {
    const p = linePos(r, l);
    chosen = r;
    fly({ ...p, z: Math.max(deep() + 0.1, Math.min(4.5, w / 350)) });
  }
  function goTicket(t) {
    chosen = t.repo;
    fly(goalTicket(t), t);
  }
  function fit() {
    fly(mapGoal());
  }
  function back() {
    if (insideRepo() && chosen && cam.z > goalRepo(chosen).z + 0.12) goRepo(chosen);
    else fit();
  }
  function zoom(factor, x = w / 2, y = h / 2) {
    anim = null;
    clearSelection();
    const z = clamp(cam.z * factor, mapZoom(), 6);
    if (cam.z < deep() && z >= deep()) chosen = pickAt(x, y);
    cam = {
      x: cam.x + (x - w / 2) * (1 / cam.z - 1 / z),
      y: cam.y + (y - h / 2) * (1 / cam.z - 1 / z),
      z,
    };
    bound();
    redraw();
  }
  function bound() {
    if (!bounds) return;
    const home = insideRepo() && chosen;
    const x = home ? home.x : bounds.x,
      y = home ? home.y : bounds.y;
    const dx = home ? 250 + depth(home) * 0.13 : bounds.width / 2;
    const dy = home ? depth(home) / 2 + 72 : bounds.height / 2;
    cam.x = clamp(cam.x, x - dx, x + dx);
    cam.y = clamp(cam.y, y - dy, y + dy);
  }
  const anchor = (e) => {
    const b = host.getBoundingClientRect();
    return [e.clientX - b.left, e.clientY - b.top];
  };
  host.onwheel = (e) => {
    if (!byDepth.length) return;
    e.preventDefault();
    zoom(Math.exp(clamp(-e.deltaY * (e.ctrlKey ? 0.012 : 0.002), -0.42, 0.42)), ...anchor(e));
  };
  host.onpointerdown = (e) => {
    if (!byDepth.length || e.button !== 0 || e.target.closest("button")) return;
    anim = null;
    host.setPointerCapture(e.pointerId);
    drag = { x: e.clientX, y: e.clientY, a: cam, moved: false };
    host.classList.add("grabbing");
  };
  host.onpointermove = (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x,
      dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    if (!drag.moved) clearSelection();
    drag.moved = true;
    cam = { x: drag.a.x - dx / cam.z, y: drag.a.y - dy / cam.z, z: cam.z };
    bound();
    redraw();
  };
  host.onpointerup = (e) => {
    if (!drag) return;
    const moved = drag.moved;
    drag = null;
    host.classList.remove("grabbing");
    if (moved) return;
    const [x, y] = anchor(e);
    if (!insideRepo()) goRepo(pickAt(x, y));
    else if (chosen) {
      const t = chosen.tickets.find((t) => {
        const p = boxPos(t);
        return Math.hypot((p.x - cam.x) * cam.z + w / 2 - x, (p.y - cam.y) * cam.z + h / 2 - y) < 23;
      });
      if (t) goTicket(t);
      else {
        clearSelection();
        redraw();
      }
    }
  };
  host.onpointercancel = () => {
    drag = null;
    host.classList.remove("grabbing");
  };
  const resize = () => {
    const refit = chosen && !selection && Math.abs(cam.z - goalRepo(chosen).z) < 0.02;
    const onMap = bounds && !chosen && Math.abs(cam.z - mapZoom()) < 0.02;
    w = host.clientWidth;
    h = host.clientHeight;
    if (!w || !h) return;
    renderer.resize(w, h);
    if (selection) cam = goalTicket(selection);
    else if (refit) cam = goalRepo(chosen);
    else if (onMap) cam = mapGoal();
    bound();
    redraw();
  };
  const ro = new ResizeObserver(resize);
  ro.observe(host);
  const visibility = () => {
    if (document.hidden) {
      cancelAnimationFrame(raf);
      raf = 0;
      if (anim) cam = anim.b;
      anim = null;
    } else redraw();
  };
  document.addEventListener("visibilitychange", visibility);
  return {
    setData,
    goRepo,
    goTicket,
    back,
    fit,
    zoom,
    clear() {
      clearSelection();
      redraw();
    },
    setEco(enabled) {
      eco = enabled;
      renderer.resize(w, h, eco ? 1 : resolution);
      redraw();
    },
    destroy() {
      stopped = true;
      cancelAnimationFrame(raf);
      ro.disconnect();
      document.removeEventListener("visibilitychange", visibility);
      host.onwheel = host.onpointerdown = host.onpointermove = host.onpointerup = host.onpointercancel = null;
      pins.replaceChildren();
      shell.destroy({ children: true });
      for (const tx of [building, line, plain, gold]) tx.destroy(true);
      renderer.destroy({ removeView: true });
    },
  };
}
