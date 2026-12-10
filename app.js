// 段階2a: 実機で時刻と押下を測るための薄い画面。計時アプリ本体ではない。
// 測定が目的なので、2秒以内の再押下も捨てずに全部記録する(印だけ付ける)。
// ponytail: 同時に開いた2画面は考えていない(後から書いた方で上書き)。段階2bの保存で扱う

import { stampPress, pressInfo } from './timing.js';

const KEY = 'kart-2a';
const DRIVERS = 4;
const COLORS = ['#e5484d', '#3b82f6', '#22a06b', '#d9a400'];
const NAMES = { lap: 'ラップ', sector: '区間' };
const $ = (id) => document.getElementById(id);

let page = 1;
let records = [];
let saveError = '';

// 読み込めない保存データは上書きしない
let canSave = true;
try {
  const saved = JSON.parse(localStorage.getItem(KEY));
  if (saved) {
    if (!Array.isArray(saved.records)) throw new Error('形式が違う');
    records = saved.records;
    page = saved.page + 1;
  }
} catch (e) {
  canSave = false;
  saveError = `保存の読込失敗: ${e.message}`;
}

function save() {
  if (!canSave) return;
  try {
    localStorage.setItem(KEY, JSON.stringify({ page, records }));
    saveError = '';
  } catch (e) {
    saveError = `保存失敗: ${e.message}`;
  }
}

const sec = (ms) => (ms / 1000).toFixed(3);

function line(r) {
  const info = pressInfo(records, r);
  const parts = [`${r.driver + 1} ${NAMES[r.kind]}`];
  if (info.fromLap) parts.push(`${sec(info.fromLap.ms)}秒`);
  if (info.drift !== null) parts.push(`m−t ${info.drift.toFixed(1)}ms`);
  parts.push(`遅れ ${(r.perfNow - r.ts).toFixed(1)}ms`);
  if (info.fromLap?.flagged) parts.push('要確認');
  if (info.quick) parts.push('2秒以内');
  return parts.join(' / ');
}

function showHeader() {
  $('count').textContent = saveError || `記録 ${records.length}件`;
}

function showDriver(driver) {
  const mine = records.filter((r) => r.driver === driver);
  const laps = mine.filter((r) => r.kind === 'lap');
  const last = mine.at(-1);
  let text = `${driver + 1}  ラップ${laps.length}回`;
  if (last) {
    const info = pressInfo(records, last);
    if (info.fromLap) text += `  ${sec(info.fromLap.ms)}秒${info.fromLap.flagged ? ' 要確認' : ''}`;
    if (info.quick) text += '  2秒以内';
  }
  $(`info${driver}`).textContent = text;
}

function showLast() {
  $('last').replaceChildren(
    ...records.slice(-2).reverse().map((r) => Object.assign(document.createElement('div'), { textContent: line(r) })),
  );
}

function showAll() {
  showHeader();
  for (let d = 0; d < DRIVERS; d++) showDriver(d);
  showLast();
}

// 消灯防止。10分放置の試験で画面が消えないようにする
let lock = null;
let locking = false;

async function keepAwake() {
  if (lock || locking) return;
  if (!navigator.wakeLock) {
    $('wake').textContent = '消灯防止 非対応';
    return;
  }
  locking = true;
  try {
    lock = await navigator.wakeLock.request('screen');
    $('wake').textContent = '消灯防止 有効';
    lock.addEventListener('release', () => {
      lock = null;
      $('wake').textContent = '消灯防止 解除';
    });
  } catch {
    $('wake').textContent = '消灯防止 失敗';
  } finally {
    locking = false;
  }
}

function press(e, driver, kind) {
  if (e.button !== 0) return;
  const perfNow = performance.now();
  const dateNow = Date.now();
  records.push({
    n: (records.at(-1)?.n ?? 0) + 1,
    driver,
    kind,
    ...stampPress(e.timeStamp, perfNow, dateNow),
    page,
    ts: e.timeStamp,
    perfNow,
    dateNow,
    x: Math.round(e.clientX),
    y: Math.round(e.clientY),
    w: e.width,
    h: e.height,
    pointer: e.pointerType,
  });
  save();
  const button = e.currentTarget;
  button.classList.add('hit');
  setTimeout(() => button.classList.remove('hit'), 150);
  showHeader();
  showDriver(driver);
  showLast();
  keepAwake();
}

for (let d = 0; d < DRIVERS; d++) {
  const row = document.createElement('div');
  row.className = 'row';
  row.style.setProperty('--c', COLORS[d]);
  const info = Object.assign(document.createElement('div'), { className: 'info', id: `info${d}` });
  const buttons = Object.assign(document.createElement('div'), { className: 'buttons' });
  for (const kind of ['lap', 'sector']) {
    const button = Object.assign(document.createElement('button'), { type: 'button', textContent: NAMES[kind] });
    button.dataset.driver = d;
    button.dataset.kind = kind;
    button.addEventListener('pointerdown', (e) => press(e, d, kind));
    buttons.append(button);
  }
  row.append(info, buttons);
  $('rows').append(row);
}

function exportText() {
  return JSON.stringify({
    app: 'kart-2a',
    exportedAt: new Date().toISOString(),
    userAgent: navigator.userAgent,
    screen: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
    standalone: matchMedia('(display-mode: standalone)').matches || navigator.standalone === true,
    records,
  });
}

let armed = 0; // 消去は2回押し
function disarm() {
  clearTimeout(armed);
  armed = 0;
  $('clear').textContent = '消去';
}

function showPanel() {
  $('list').replaceChildren(
    ...records.toReversed().map((r) => Object.assign(document.createElement('li'), { textContent: line(r), value: r.n })),
  );
  $('json').value = exportText();
}

$('open').addEventListener('click', () => {
  $('msg').textContent = saveError;
  showPanel();
  $('panel').hidden = false;
});

$('close').addEventListener('click', () => {
  disarm();
  $('panel').hidden = true;
});

$('copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('json').value);
    $('msg').textContent = 'コピーしました';
  } catch {
    $('json').select();
    $('msg').textContent = '自動コピーできません。下の枠を選んでコピーしてください';
  }
});

$('clear').addEventListener('click', () => {
  if (!armed) {
    $('clear').textContent = 'もう一度で消去';
    armed = setTimeout(disarm, 3000);
    return;
  }
  disarm();
  records = [];
  canSave = true;
  save();
  showAll();
  showPanel();
  $('msg').textContent = saveError || '消去しました';
});

document.addEventListener('contextmenu', (e) => e.preventDefault());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') keepAwake();
});

save(); // ページ番号を進めて残す
showAll();
keepAwake();
