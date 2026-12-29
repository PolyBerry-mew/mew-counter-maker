'use strict';

const FRAME_SIZE = 400;    // panel is about 200 game units wide, drawn at 2x
const CORNER = 28;
const MAX_FRAMES = 120;
const FPS = 10;            // video
const MAX_SECONDS = 10;

const $ = id => document.getElementById(id);
const openView = $('open'), foldedView = $('folded');

let art = null;            // { name, frames, delays, zoom, x, y, video }
let current = 0;           // frame on screen
let playTimer = 0, reloadTimer = 0;
let loadNumber = 0;        // only the newest load may touch the page
let opening = false, making = false;

class UserError extends Error {}

function newCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  c.getContext('2d', { willReadFrequently: true });   // stays off the GPU, saves much faster
  return c;
}

function shrink(source, w, h, scale) {
  const s = Math.min(1, scale);
  const c = newCanvas(w * s, h * s);
  const g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.drawImage(source, 0, 0, c.width, c.height);
  return c;
}

// ---- pictures ----

function imageType(b) {
  const tag = (at, s) => [...s].every((ch, i) => b[at + i] === ch.charCodeAt(0));
  if (tag(0, 'GIF8')) return 'image/gif';
  if (tag(0, 'RIFF') && tag(8, 'WEBP')) return 'image/webp';
  if (tag(1, 'PNG')) return 'image/png';
  return '';
}

function isAnimated(b, type) {
  if (type === 'image/gif') return true;
  if (type === 'image/webp') return b[15] === 0x58 && (b[20] & 2) !== 0;   // VP8X with the animation bit
  // animated PNGs have an acTL chunk before the picture data
  const view = new DataView(b.buffer);
  for (let at = 8; at + 8 <= b.length; at += 12 + view.getUint32(at)) {
    const chunk = String.fromCharCode(...b.subarray(at + 4, at + 8));
    if (chunk === 'acTL') return true;
    if (chunk === 'IDAT') return false;
  }
  return false;
}

// null = not animated
async function loadAnimation(file, stale) {
  const type = imageType(new Uint8Array(await file.slice(0, 12).arrayBuffer()));
  if (!type) return null;
  const data = await file.arrayBuffer();
  if (!window.ImageDecoder || !await ImageDecoder.isTypeSupported(type)) {
    if (!isAnimated(new Uint8Array(data), type)) return null;
    const kind = { 'image/gif': 'GIFs', 'image/webp': 'Animated WebPs', 'image/png': 'Animated PNGs' }[type];
    throw new UserError(kind + ' need Chrome, Edge or Firefox');
  }

  const decoder = new ImageDecoder({ data, type });
  try {
    await decoder.tracks.ready;
    await decoder.completed;
    const count = decoder.tracks.selectedTrack.frameCount;
    if (count < 2) return null;

    // long ones keep every Nth frame and the total time
    const step = Math.ceil(count / MAX_FRAMES);
    const frames = [], delays = [];
    for (let i = 0; i < count; i++) {
      const { image } = await decoder.decode({ frameIndex: i });
      if (stale()) { image.close(); return null; }
      const w = image.displayWidth, h = image.displayHeight;
      const ms = Math.round((image.duration || 0) / 1000);
      if (i % step === 0) {
        frames.push(shrink(image, w, h, 600 / Math.max(w, h)));
        delays.push(0);
      }
      delays[delays.length - 1] += ms < 20 ? 100 : ms;
      image.close();
    }
    return { frames, delays };
  } finally {
    decoder.close();
  }
}

async function loadStill(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const w = img.naturalWidth, h = img.naturalHeight;
    return { frames: [shrink(img, w, h, 2000 / Math.max(w, h))], delays: [100] };
  } finally {
    URL.revokeObjectURL(url);
  }
}

// ---- video ----

function waitFor(target, event) {
  return new Promise((resolve, reject) => {
    const done = fn => () => {
      clearTimeout(timer);
      target.removeEventListener(event, ok);
      target.removeEventListener('error', bad);
      fn();
    };
    const ok = done(resolve);
    const bad = done(() => reject(new UserError("Your browser can't read this video")));
    const timer = setTimeout(bad, 20000);
    target.addEventListener(event, ok);
    target.addEventListener('error', bad);
  });
}

function seek(video, time) {
  const seeked = waitFor(video, 'seeked');
  video.currentTime = time;
  return seeked;
}

async function openVideo(file) {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  const ready = waitFor(video, 'loadeddata');
  video.src = URL.createObjectURL(file);
  try {
    await ready;
    if (!video.videoWidth) throw new UserError("Your browser can't read this video");
    // some webm files don't say how long they are until you seek past the end
    if (!isFinite(video.duration)) await seek(video, 1e7);
    if (!isFinite(video.duration)) throw new UserError("Can't tell how long this video is");
    return video;
  } catch (e) {
    closeVideo(video);
    throw e;
  }
}

function closeVideo(video) {
  if (!video) return;
  URL.revokeObjectURL(video.src);
  video.removeAttribute('src');
  video.load();
}

// Plays the video and takes frames as they pass. Gives the next frame needed: it
// stops early if one was missed or the tab is hidden.
function playThrough(video, start, next, count, stale, onFrame) {
  return new Promise(resolve => {
    let over = false, timer = 0;
    const stop = () => {
      over = true;
      clearTimeout(timer);
      video.pause();
      resolve(next);
    };
    const wait = () => {
      clearTimeout(timer);
      timer = setTimeout(stop, 1500);
      video.requestVideoFrameCallback(step);
    };
    const step = (now, info) => {
      if (over) return;
      const slot = Math.floor((info.mediaTime - start) * FPS + 0.01);
      if (stale() || slot > next) return stop();
      if (slot === next) onFrame(next++);
      if (next === count) stop(); else wait();
    };
    wait();
    video.play().catch(stop);
  });
}

// calls onFrame as they arrive
async function grabFrames(video, start, seconds, stale, onFrame) {
  const w = video.videoWidth, h = video.videoHeight;
  const scale = Math.min(854 / Math.max(w, h), 480 / Math.min(w, h));
  const count = Math.max(1, Math.round(seconds * FPS));
  const take = i => onFrame(shrink(video, w, h, scale), i, count);
  const at = i => Math.min(start + i / FPS + 0.001, Math.max(0, video.duration - 0.02));

  // playing is much faster than seeking to every frame
  let tries = video.requestVideoFrameCallback ? 3 : 0;
  for (let i = 0; i < count;) {
    await seek(video, at(i));
    if (stale()) return;
    take(i++);
    if (tries && i < count) {
      const next = await playThrough(video, start, i, count, stale, take);
      if (stale()) return;
      if (next === i) tries--;
      i = next;
    }
  }
}

// ---- drawing ----

function crop(a) {
  const w = a.frames[0].width, h = a.frames[0].height;
  a.zoom = Math.min(8, Math.max(1, a.zoom));
  const side = Math.min(w, h) / a.zoom;
  const hx = side / 2 / w, hy = side / 2 / h;
  a.x = Math.min(1 - hx, Math.max(hx, a.x));
  a.y = Math.min(1 - hy, Math.max(hy, a.y));
  return { x: a.x * w - side / 2, y: a.y * h - side / 2, side, w, h };
}

const renderCanvas = newCanvas(FRAME_SIZE, FRAME_SIZE);

// one frame as it goes into the mod
function render(a, index, darkness, target = renderCanvas) {
  const n = FRAME_SIZE, g = target.getContext('2d'), r = crop(a);
  g.globalCompositeOperation = 'source-over';
  g.imageSmoothingQuality = 'high';
  g.fillStyle = '#1e1e2e';
  g.fillRect(0, 0, n, n);
  g.drawImage(a.frames[index], r.x, r.y, r.side, r.side, 0, 0, n, n);
  g.fillStyle = `rgba(0, 0, 0, ${darkness / 100})`;
  g.fillRect(0, 0, n, n);
  // cut the corners
  g.globalCompositeOperation = 'destination-in';
  g.fillStyle = '#000';
  g.beginPath();
  g.roundRect(0, 0, n, n, CORNER);
  g.fill();
  return target;
}

function draw() {
  if (art) render(art, current, +$('darkness').value);
  drawPanel(openView, 200, false);
  drawPanel(foldedView, 52, true);
}

// everything below is in game units, panel = 200 wide
function drawPanel(view, height, folded) {
  const w = Math.round(view.clientWidth * devicePixelRatio);
  const h = Math.round(w * height / 200);
  if (view.width !== w || view.height !== h) { view.width = w; view.height = h; }
  const g = view.getContext('2d');
  g.setTransform(w / 200, 0, 0, w / 200, 0, 0);
  g.clearRect(0, 0, 200, height);
  g.imageSmoothingQuality = 'high';

  const outline = () => { g.beginPath(); g.roundRect(0.5, 0.5, 199, height - 1, 13.5); };
  if (!art) {
    outline();
    g.fillStyle = '#181825'; g.fill();
    g.strokeStyle = '#45475a'; g.stroke();
    if (!folded) {
      g.fillStyle = '#a6adc8';
      g.font = '9px "Segoe UI", system-ui, sans-serif';
      g.textAlign = 'center';
      g.fillText('Drop a file here', 100, 103);
      g.textAlign = 'left';
    }
    return;
  }
  g.drawImage(renderCanvas, 0, 0, 200, height);
  outline();
  g.strokeStyle = 'rgba(0, 0, 0, 0.7)'; g.stroke();

  const say = (text, size, weight, color, x, y) => {
    g.font = `${weight} ${size}px "Segoe UI", system-ui, sans-serif`;
    g.fillStyle = 'rgba(0, 0, 0, 0.85)'; g.fillText(text, x, y + 1);
    g.fillStyle = color; g.fillText(text, x, y);
  };
  say('ENCOUNTERS', 10, 700, '#bebec8', 12, 18);
  say('1,234', 22, 700, '#fff', 12, 42);
  say('total 5,678', 11, 400, '#bebec8', 82, 41);
  if (folded) return;
  [['Zubat', 512], ['Geodude', 301], ['Machop', 240], ['Onix', 118], ['Paras', 63]].forEach(([name, n], i) => {
    const y = 56 + i * 26;
    g.fillStyle = 'rgba(255, 255, 255, 0.1)';
    g.beginPath(); g.roundRect(6, y, 188, 23, 3); g.fill();
    say(name, 12, 400, '#fff', 14, y + 16);
    say(String(n), 12, 400, '#fff', 166, y + 16);
  });
}

function play() {
  clearTimeout(playTimer);
  if (!art || (art.frames.length < 2 && !art.loading)) return;
  playTimer = setTimeout(() => {
    current = (current + 1) % art.frames.length;
    draw();
    play();
  }, art.delays[current]);
}

// ---- opening files ----

const say = text => { $('status').textContent = text; };
function updateControls() {
  $('make').disabled = opening || making || !art || !!art.loading;
  $('start').disabled = $('length').disabled = opening;
}

function show(a) {
  if (art && art.video !== a.video) closeVideo(art.video);
  art = a;
  current = 0;
  openView.classList.add('loaded');
  $('video').hidden = !a.video;
  draw();
  play();
}

async function openFile(file) {
  const number = ++loadNumber, stale = () => number !== loadNumber;
  clearTimeout(reloadTimer);
  const base = { name: file.name.replace(/\.[^.]*$/, '') || 'picture', zoom: 1, x: 0.5, y: 0.5, video: null };
  say('Loading...');
  opening = true;
  updateControls();
  let video = null;
  try {
    if (/^video\//.test(file.type) || /\.(mp4|mov|m4v|webm|mkv|avi|wmv|ogv)$/i.test(file.name)) {
      video = await openVideo(file);
      if (stale()) return closeVideo(video);
      const total = Math.floor(video.duration * 10) / 10;
      await loadPart({ ...base, video, total, start: 0, length: Math.max(0.1, Math.min(5, total)) }, stale);
      return;
    }
    const loaded = await loadAnimation(file, stale) || (stale() ? null : await loadStill(file));
    if (stale()) return;
    opening = false;
    show({ ...base, ...loaded });
    say(art.frames.length > 1 ? `${art.frames.length} frames` : '');
  } catch (e) {
    if (stale()) return;
    say(errorText(e));
    opening = false;
    // the old video was cut off mid-load, so load its part again
    if (art && art.loading && art.video !== video) reloadPart(errorText(e) + '. ');
  } finally {
    if (video && (!art || art.video !== video)) closeVideo(video);
  }
  updateControls();
}

function setSliders(a) {
  const max = Math.max(0.1, Math.min(MAX_SECONDS, a.total));
  Object.assign($('length'), { min: Math.min(1, max), max });
  $('length').value = a.length;
  $('start').max = Math.max(0, a.total - a.length).toFixed(1);
  $('start').value = a.start;
  videoText();
}

async function loadPart(a, stale, note = '') {
  await grabFrames(a.video, a.start, a.length, stale, (frame, i, count) => {
    if (i === 0) {
      // keep the crop if it's the same video
      const sameVideo = art && art.video === a.video;
      const from = sameVideo ? art : a;
      if (!sameVideo) setSliders(a);
      show({ ...a, zoom: from.zoom, x: from.x, y: from.y, frames: [frame], delays: [1000 / FPS], loading: true });
      opening = false;
      updateControls();
    } else {
      art.frames.push(frame);
      art.delays.push(1000 / FPS);
    }
    say(`${note}Loading ${i + 1}/${count}`);
  });
  if (stale()) return;
  art.loading = false;
  say(`${art.frames.length} frames`);
  updateControls();
}

function errorText(e) {
  return e instanceof UserError ? e.message : "Can't open that file";
}

function reloadPart(note) {
  const number = ++loadNumber, stale = () => number !== loadNumber;
  loadPart(art, stale, note).catch(e => { if (!stale()) say(errorText(e)); });
}

function videoText() {
  const t = +$('start').value;
  $('startText').textContent = `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;
  $('lengthText').textContent = `${(+$('length').value).toFixed(1)} s`;
}

function videoChanged() {
  $('start').max = Math.max(0, art.total - $('length').value).toFixed(1);
  art.start = +$('start').value;
  art.length = +$('length').value;
  videoText();
  loadNumber++;      // drops any load in progress
  art.loading = true;
  say('Loading...');
  updateControls();
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(reloadPart, 250, '');
}

// ---- mod file ----

const num = i => String(i).padStart(3, '0');
const xml = s => s.replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]);

async function png(canvas) {
  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('no png');
  return new Uint8Array(await blob.arrayBuffer());
}

const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

async function buildMod(a, darkness, name, progress) {
  const work = newCanvas(FRAME_SIZE, FRAME_SIZE);
  const frames = [], delays = [];
  for (let i = 0; i < a.frames.length; i++) {
    const data = await png(render(a, i, darkness, work));
    // repeated frames become one longer frame
    if (frames.length && same(frames[frames.length - 1], data)) delays[delays.length - 1] += a.delays[i];
    else { frames.push(data); delays.push(a.delays[i]); }
    progress(`Making ${i + 1}/${a.frames.length}`);
  }

  // unique names so two counter mods don't collide in game
  const sha = await crypto.subtle.digest('SHA-1', await new Blob([name, ...frames]).arrayBuffer());
  const id = [...new Uint8Array(sha, 0, 4)].map(b => b.toString(16).padStart(2, '0')).join('');
  const prefix = 'mewcounter-' + id, folder = 'mewcounter_' + id;

  const info = `<?xml version="1.0" encoding="UTF-8"?>
<resource name="${xml('Méw Counter - ' + name)}" version="1.0" description="Encounter counter background" author="Team Méw" weblink="">
    <theme_extensions theme_extension_revision="1">
        <theme_extension name="Mew Counter ${id}" path="${folder}/counter.xml" is_mobile="false"/>
    </theme_extensions>
</resource>
`;

  const images = frames.map((_, i) => `    <images file="res/${num(i)}.png" filter="linear">
        <area name="${prefix}-f${num(i)}" xywh="*"/>
    </images>
`).join('');
  const fill = frames.length === 1
    ? `        <alias name="${prefix}.fill" ref="${prefix}-f000"/>\n`
    : `        <animation name="${prefix}.fill" timeSource="enabled">\n`
      + delays.map((d, i) => `            <frame ref="${prefix}-f${num(i)}" duration="${d}"/>\n`).join('')
      + '        </animation>\n';
  // the theme refs itself: keeps the current theme's counter and changes only these params
  const counter = `<?xml version="1.0" encoding="UTF-8"?>
<themes>
${images}    <images>
${fill}    </images>
    <theme name="hud-encounter-panel" ref="hud-encounter-panel">
        <param name="fillImage"><image>${prefix}.fill</image></param>
        <param name="awakeOpacity"><float>1.0</float></param>
        <param name="restOpacity"><float>1.0</float></param>
    </theme>
</themes>
`;

  const icon = newCanvas(128, 128), g = icon.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.drawImage(render(a, 0, darkness, work), 0, 0, 128, 128);

  const utf8 = new TextEncoder();
  return zip([
    ['info.xml', utf8.encode(info)],
    ['icon.png', await png(icon)],
    [folder + '/counter.xml', utf8.encode(counter)],
    ...frames.map((data, i) => [`${folder}/res/${num(i)}.png`, data]),
  ]);
}

const crcTable = new Uint32Array(256).map((_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xEDB88320 ^ (n >>> 1) : n >>> 1;
  return n;
});

function crc32(data) {
  let c = -1;
  for (let i = 0; i < data.length; i++) c = crcTable[(c ^ data[i]) & 255] ^ (c >>> 8);
  return ~c >>> 0;
}

// file names must be plain ASCII
async function zip(files) {
  const parts = [], central = [];
  let offset = 0, centralSize = 0;
  const now = new Date();
  const time = now.getHours() << 11 | now.getMinutes() << 5 | now.getSeconds() >> 1;
  const date = (now.getFullYear() - 1980) << 9 | (now.getMonth() + 1) << 5 | now.getDate();

  for (const [path, data] of files) {
    const name = new TextEncoder().encode(path);
    const packed = new Uint8Array(await new Response(
      new Blob([data]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());

    // these 26 bytes are the same in both headers
    const shared = new DataView(new ArrayBuffer(26));
    shared.setUint16(0, 20, true);      // version needed
    shared.setUint16(4, 8, true);       // deflate
    shared.setUint16(6, time, true);
    shared.setUint16(8, date, true);
    shared.setUint32(10, crc32(data), true);
    shared.setUint32(14, packed.length, true);
    shared.setUint32(18, data.length, true);
    shared.setUint16(22, name.length, true);

    parts.push(new Uint8Array([0x50, 0x4B, 3, 4]), shared, name, packed);

    const tail = new DataView(new ArrayBuffer(14));
    tail.setUint32(10, offset, true);
    central.push(new Uint8Array([0x50, 0x4B, 1, 2, 20, 0]), shared, tail, name);

    offset += 30 + name.length + packed.length;
    centralSize += 46 + name.length;
  }

  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054B50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end], { type: 'application/octet-stream' });
}

async function makeMod() {
  const name = art.name + ' counter';
  // copy, so dragging or opening another file meanwhile can't change it
  const a = { ...art, frames: art.frames.slice(), delays: art.delays.slice() };
  const number = loadNumber;
  const progress = text => { if (number === loadNumber) say(text); };
  making = true;
  updateControls();
  let text;
  try {
    const url = URL.createObjectURL(await buildMod(a, +$('darkness').value, name, progress));
    const link = document.createElement('a');
    link.href = url;
    link.download = name + '.mod';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    text = `Saved ${name}.mod. In game: Mod Management, Import Mod, enable it, restart.`;
  } catch (e) {
    console.error(e);
    text = "Couldn't make the mod";
  }
  making = false;
  progress(text);
  updateControls();
}

// ---- controls ----

$('pick').onclick = () => $('file').click();
$('file').onchange = e => {
  if (e.target.files[0]) openFile(e.target.files[0]);
  e.target.value = '';
};
$('make').onclick = makeMod;
$('darkness').oninput = () => {
  $('darknessText').textContent = $('darkness').value + '%';
  draw();
};
$('start').oninput = $('length').oninput = videoChanged;

addEventListener('dragover', e => { e.preventDefault(); document.body.classList.add('drop'); });
addEventListener('dragleave', e => { if (!e.relatedTarget) document.body.classList.remove('drop'); });
addEventListener('drop', e => {
  e.preventDefault();
  document.body.classList.remove('drop');
  if (e.dataTransfer.files[0]) openFile(e.dataTransfer.files[0]);
});

function move(dx, dy) {
  const r = crop(art), k = r.side / openView.clientWidth;
  art.x -= dx * k / r.w;
  art.y -= dy * k / r.h;
  crop(art);
  draw();
}

function zoom(factor) {
  art.zoom *= factor;
  crop(art);
  draw();
}

const fingers = new Map();
const spread = () => {
  const [a, b] = [...fingers.values()];
  return Math.hypot(a.x - b.x, a.y - b.y);
};
openView.onpointerdown = e => {
  if (!art || e.button) return;
  openView.setPointerCapture(e.pointerId);
  fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
};
openView.onpointermove = e => {
  const last = fingers.get(e.pointerId);
  if (!last) return;
  const before = fingers.size === 2 ? spread() : 0;
  fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  move((e.clientX - last.x) / fingers.size, (e.clientY - last.y) / fingers.size);
  if (before) zoom(spread() / before);
};
openView.onpointerup = openView.onpointercancel = e => fingers.delete(e.pointerId);

openView.addEventListener('wheel', e => {
  if (!art) return;
  e.preventDefault();
  // Firefox can report lines instead of pixels; touchpad pinch sends ctrl with tiny steps
  const d = e.deltaY * (e.deltaMode ? 33 : 1) * (e.ctrlKey ? 8 : 1);
  zoom(Math.pow(1.1, -Math.max(-300, Math.min(300, d)) / 100));
}, { passive: false });

openView.onkeydown = e => {
  if (!art || e.ctrlKey || e.metaKey) return;
  const step = { ArrowLeft: [10, 0], ArrowRight: [-10, 0], ArrowUp: [0, 10], ArrowDown: [0, -10] }[e.key];
  if (step) move(...step);
  else if (e.key === '+' || e.key === '=') zoom(1.1);
  else if (e.key === '-') zoom(1 / 1.1);
  else return;
  e.preventDefault();
};

new ResizeObserver(draw).observe(openView);
draw();
