const MAX_BYTES = 100 * 1024 * 1024;
const THUMB_WORKERS = Math.min(3, Math.max(1, (navigator.hardwareConcurrency || 2) - 1));
// Thiết bị cảm ứng (nhất là iOS) giới hạn canvas khoảng 16 triệu pixel.
const VIEW_PIXELS = matchMedia('(pointer: coarse)').matches ? 16e6 : 64e6;

const $ = (id) => document.getElementById(id);
const formatSize = (b) => (b < 1048576 ? `${Math.ceil(b / 1024)} KB` : `${(b / 1048576).toFixed(1)} MB`);
const describe = (m) => `${m.width} × ${m.height} px, ${m.mode} ${m.depth} bit`;

// ---------- Worker ----------
const workerUrl = URL.createObjectURL(new Blob([`(${psdWorker})()`], { type: 'text/javascript' }));

function createWorker() {
  const worker = new Worker(workerUrl);
  let settle;
  worker.onmessage = ({ data }) => (data.error ? settle.reject(new Error(data.error)) : settle.resolve(data.result));
  worker.onerror = () => settle?.reject(new Error('Không đọc được file. Trình duyệt có thể thiếu bộ nhớ.'));
  return {
    run: (job) => new Promise((resolve, reject) => { settle = { resolve, reject }; worker.postMessage(job); }),
    stop: () => worker.terminate(),
  };
}

// ---------- Danh sách ----------
let items = [];
const queue = [];
let running = 0;
const idle = [];
let notice = '';

function updateStatus() {
  const waiting = items.filter((i) => i.state === 'waiting').length;
  const failed = items.filter((i) => i.state === 'failed').length;
  const parts = [];
  if (items.length) parts.push(`${items.length} file`);
  if (waiting) parts.push(`đang đọc ${waiting}`);
  if (failed) parts.push(`${failed} không xem được`);
  if (notice) parts.push(notice);
  $('status').textContent = parts.join(', ');
  $('empty').hidden = items.length > 0;
  $('clear').hidden = !items.length;
}

function addFiles(files) {
  const psds = files.filter((f) => /\.(psd|psb)$/i.test(f.name));
  const skipped = files.length - psds.length;
  const key = (f) => `${f.webkitRelativePath || ''}|${f.name}|${f.size}|${f.lastModified}`;
  const known = new Set(items.map((i) => key(i.file)));
  let duplicates = 0;
  for (const file of psds) {
    if (known.has(key(file))) { duplicates++; continue; }
    known.add(key(file));
    const item = { file, state: 'waiting' };
    items.push(item);
    buildItem(item);
    if (file.size > MAX_BYTES) fail(item, 'File vượt quá giới hạn 100 MB.');
    else queue.push(item);
  }
  notice = [skipped && `bỏ qua ${skipped} file không phải PSD`, duplicates && `${duplicates} file đã có sẵn`].filter(Boolean).join(', ');
  updateStatus();
  pump();
}

function buildItem(item) {
  const li = document.createElement('li');
  li.className = 'item';
  li.innerHTML = `
    <button type="button" class="open" disabled>
      <span class="frame"><span>Đang đọc ảnh</span></span>
      <span class="name"></span><span class="meta"></span>
    </button>
    <button type="button" class="remove">Bỏ</button>`;
  li.querySelector('.name').textContent = li.querySelector('.name').title = item.file.name;
  li.querySelector('.meta').textContent = formatSize(item.file.size);
  li.querySelector('.open').onclick = () => openViewer(item);
  const remove = li.querySelector('.remove');
  remove.setAttribute('aria-label', `Bỏ ${item.file.name} khỏi danh sách`);
  remove.onclick = () => {
    const neighbour = li.nextElementSibling || li.previousElementSibling;
    dispose(item);
    items = items.filter((i) => i !== item);
    updateStatus();
    (neighbour?.querySelector('.remove') || $('pickFiles')).focus();
  };
  item.el = li;
  $('sheet').append(li);
}

function dispose(item) {
  item.removed = true;
  if (item.url) URL.revokeObjectURL(item.url);
  item.el.remove();
}

function fail(item, message) {
  item.state = 'failed';
  item.el.classList.add('failed');
  item.el.querySelector('.frame span').textContent = message;
}

function pump() {
  while (running < THUMB_WORKERS && queue.length) {
    const item = queue.shift();
    if (!item.removed) makeThumb(item);
  }
}

async function makeThumb(item) {
  running++;
  const worker = idle.pop() || createWorker();
  try {
    const { meta, blob } = await worker.run({ file: item.file, thumb: true });
    if (!item.removed) {
      item.state = 'ready';
      item.url = URL.createObjectURL(blob);
      item.el.style.setProperty('--ratio', meta.width / meta.height);
      const img = new Image(meta.width, meta.height);
      img.alt = '';
      img.src = item.url;
      const frame = item.el.querySelector('.frame');
      frame.classList.add('ready');
      frame.replaceChildren(img);
      item.el.querySelector('.meta').textContent = `${describe(meta)}, ${formatSize(item.file.size)}`;
      item.el.querySelector('.open').disabled = false;
    }
  } catch (e) {
    if (!item.removed) fail(item, e.message);
  }
  idle.push(worker);
  running--;
  updateStatus();
  updateNav();
  pump();
}

// ---------- Chọn và kéo thả ----------
for (const [button, input] of [['pickFiles', 'files'], ['pickFolder', 'folder']]) {
  $(button).onclick = () => $(input).click();
  $(input).onchange = () => { addFiles([...$(input).files]); $(input).value = ''; };
}
$('clear').onclick = () => {
  items.forEach(dispose);
  items = [];
  queue.length = 0;
  notice = '';
  updateStatus();
  $('pickFiles').focus();
};

async function readEntry(entry) {
  if (entry.isFile) return [await new Promise((ok, no) => entry.file(ok, no))];
  const reader = entry.createReader();
  const files = [];
  // readEntries chỉ trả tối đa 100 mục mỗi lần, phải gọi đến khi rỗng.
  for (;;) {
    const batch = await new Promise((ok, no) => reader.readEntries(ok, no));
    if (!batch.length) return files;
    for (const child of batch) files.push(...(await readEntry(child)));
  }
}

const hasFiles = (e) => e.dataTransfer?.types.includes('Files');
addEventListener('dragover', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  document.body.classList.add('dragging');
});
addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
addEventListener('drop', async (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  document.body.classList.remove('dragging');
  const plain = [...e.dataTransfer.files];
  const entries = [...e.dataTransfer.items].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
  if (!entries.some((entry) => entry.isDirectory)) return addFiles(plain);
  try {
    addFiles((await Promise.all(entries.map(readEntry))).flat());
  } catch {
    notice = 'không đọc được thư mục, hãy dùng nút Chọn thư mục';
    updateStatus();
  }
});

// ---------- Xem lớn ----------
const viewer = $('viewer');
const stage = $('stage');
const canvas = $('canvas');
let current = null;
let viewWorker = null;
let meta = null;
let view = { scale: 1, x: 0, y: 0, fitted: true };

const readyItems = () => items.filter((i) => i.state === 'ready');

async function openViewer(item) {
  current = item;
  meta = null;
  // Dừng việc giải mã ảnh trước đó khi người dùng chuyển ảnh nhanh.
  viewWorker?.stop();
  const worker = (viewWorker = createWorker());
  canvas.hidden = true;
  $('viewName').textContent = item.file.name;
  $('viewMeta').textContent = formatSize(item.file.size);
  $('viewMessage').textContent = 'Đang mở ảnh';
  $('zoom').textContent = '';
  setTools(false);
  if (!viewer.open) viewer.showModal();
  updateNav();
  try {
    const result = await worker.run({ file: item.file, maxPixels: VIEW_PIXELS });
    if (viewWorker !== worker) return result.bitmap.close();
    meta = result.meta;
    canvas.width = result.bitmap.width;
    canvas.height = result.bitmap.height;
    canvas.getContext('2d').drawImage(result.bitmap, 0, 0);
    result.bitmap.close();
    canvas.setAttribute('aria-label', item.file.name);
    canvas.hidden = false;
    let note = '';
    if (meta.lowRes) note = '. File không lưu ảnh tổng hợp nên chỉ có ảnh thu nhỏ';
    else if (meta.step > 1) note = `. Đang hiển thị ở ${canvas.width} × ${canvas.height} px`;
    $('viewMeta').textContent = `${describe(meta)}, ${formatSize(item.file.size)}${note}`;
    $('viewMessage').textContent = '';
    setTools(true);
    fit();
  } catch (e) {
    if (viewWorker === worker) $('viewMessage').textContent = e.message;
  }
  if (viewWorker === worker) { worker.stop(); viewWorker = null; }
}

function setTools(on) {
  for (const id of ['zoomIn', 'zoomOut', 'fit', 'actual', 'save']) $(id).disabled = !on;
}

function updateNav() {
  const list = readyItems();
  const index = list.indexOf(current);
  $('prev').disabled = index <= 0;
  $('next').disabled = index < 0 || index >= list.length - 1;
}

function go(delta) {
  const list = readyItems();
  const target = list[list.indexOf(current) + delta];
  if (target) openViewer(target);
}

function draw() {
  const { scale, x, y } = view;
  // Tính theo kích thước gốc, nên 100% luôn đúng kể cả khi ảnh hiển thị đã được giảm mẫu.
  canvas.style.width = `${meta.width * scale}px`;
  canvas.style.height = `${meta.height * scale}px`;
  canvas.style.transform = `translate(${x}px, ${y}px)`;
  canvas.style.imageRendering = scale >= 3 ? 'pixelated' : 'auto';
  $('zoom').textContent = `${Math.round(scale * devicePixelRatio * 100)}%`;
}

function place(axis, value) {
  const size = (axis === 'x' ? meta.width : meta.height) * view.scale;
  const room = axis === 'x' ? stage.clientWidth : stage.clientHeight;
  return size <= room ? (room - size) / 2 : Math.min(0, Math.max(room - size, value));
}

function moveTo(x, y) {
  view.x = place('x', x);
  view.y = place('y', y);
  draw();
}

const fitScale = () => Math.min(1 / devicePixelRatio, stage.clientWidth / meta.width, stage.clientHeight / meta.height);

function fit() {
  if (!meta) return;
  view.scale = fitScale();
  view.fitted = true;
  moveTo(0, 0);
}

function zoomTo(scale, cx = stage.clientWidth / 2, cy = stage.clientHeight / 2) {
  if (!meta) return;
  const next = Math.min(16, Math.max(Math.min(fitScale(), 0.05), scale));
  const k = next / view.scale;
  view.scale = next;
  view.fitted = false;
  moveTo(cx - (cx - view.x) * k, cy - (cy - view.y) * k);
}

$('prev').onclick = () => go(-1);
$('next').onclick = () => go(1);
$('close').onclick = () => viewer.close();
$('fit').onclick = fit;
$('actual').onclick = () => zoomTo(1 / devicePixelRatio);
$('zoomIn').onclick = () => zoomTo(view.scale * 1.25);
$('zoomOut').onclick = () => zoomTo(view.scale / 1.25);
$('backdrop').onchange = () => { canvas.dataset.backdrop = $('backdrop').value; };
$('save').onclick = () => {
  const name = current.file.name.replace(/\.(psd|psb)$/i, '.png');
  canvas.toBlob((blob) => {
    if (!blob) { $('viewMessage').textContent = 'Không tạo được PNG, trình duyệt có thể thiếu bộ nhớ.'; return; }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }, 'image/png');
};

viewer.addEventListener('close', () => {
  viewWorker?.stop();
  viewWorker = null;
  meta = null;
  // Thu nhỏ canvas để trả lại bộ nhớ.
  canvas.width = canvas.height = 1;
  current?.el.querySelector('.open').focus();
  current = null;
});

viewer.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'SELECT' || e.ctrlKey || e.metaKey || e.altKey) return;
  const pan = { ArrowLeft: [80, 0], ArrowRight: [-80, 0], ArrowUp: [0, 80], ArrowDown: [0, -80] }[e.key];
  if (pan && (e.shiftKey || pan[1])) { if (meta) moveTo(view.x + pan[0], view.y + pan[1]); }
  else if (e.key === 'ArrowLeft') go(-1);
  else if (e.key === 'ArrowRight') go(1);
  else if (e.key === '+' || e.key === '=') zoomTo(view.scale * 1.25);
  else if (e.key === '-') zoomTo(view.scale / 1.25);
  else if (e.key === '0') fit();
  else if (e.key === '1') zoomTo(1 / devicePixelRatio);
  else return;
  e.preventDefault();
});

stage.addEventListener('wheel', (e) => {
  e.preventDefault();
  const box = stage.getBoundingClientRect();
  const delta = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
  zoomTo(view.scale * Math.exp(-delta * 0.0015), e.clientX - box.left, e.clientY - box.top);
}, { passive: false });

// Một ngón (hoặc chuột) để kéo, hai ngón để phóng.
const pointers = new Map();
stage.addEventListener('pointerdown', (e) => {
  stage.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  stage.classList.add('panning');
});
stage.addEventListener('pointermove', (e) => {
  const last = pointers.get(e.pointerId);
  if (!last || !meta) return;
  const now = { x: e.clientX, y: e.clientY };
  const other = [...pointers].find(([id]) => id !== e.pointerId)?.[1];
  if (other) {
    const box = stage.getBoundingClientRect();
    const distance = (p) => Math.max(1, Math.hypot(p.x - other.x, p.y - other.y));
    zoomTo((view.scale * distance(now)) / distance(last), (now.x + other.x) / 2 - box.left, (now.y + other.y) / 2 - box.top);
  } else {
    moveTo(view.x + now.x - last.x, view.y + now.y - last.y);
  }
  pointers.set(e.pointerId, now);
});
for (const type of ['pointerup', 'pointercancel']) {
  stage.addEventListener(type, (e) => {
    pointers.delete(e.pointerId);
    if (!pointers.size) stage.classList.remove('panning');
  });
}
new ResizeObserver(() => { if (meta) view.fitted ? fit() : moveTo(view.x, view.y); }).observe(stage);

updateStatus();
