// 計時の計算だけ。画面と保存は持たない。仕様は 計画.md の §2 と §4-1。
// ブラウザでは import して使い、`node timing.js --selftest` で自己検査する。
//
// 記録は操作を追記するだけの一覧 events で、周と区間は毎回ここで計算する。
// session: { drivers: 1..4, sectors: 1..9 }
// event:   { id, type, t, m, page, estimated?, driver?, drivers?, target?, value? }

export const CLOCK_TOLERANCE_MS = 20; // 仮の値。段階2aの実測で確定する
export const DOUBLE_PRESS_MS = 2000;

const MEASUREMENTS = ['lap', 'sector', 'startAll'];

const round3 = (x) => Math.round(x * 1000) / 1000; // 小数の誤差で 1/100 秒が下がるのを防ぐ
export const toCs = (ms) => Math.floor(round3(ms) / 10);

// 押下の時刻。補正量が不自然な時は、処理した時点の値を使う。
// 1000ms超の遅れは補正を諦めた印 estimated を付け、その押下を端に持つ周を要確認にする。
// 差が負の時は時刻の基準が違う端末とみなし、印は付けない(付けると全周が要確認になる)
export function stampPress(eventTimeStamp, perfNow, dateNow) {
  const delay = perfNow - eventTimeStamp;
  if (delay < 0) return { m: perfNow, t: dateNow };
  if (delay > 1000) return { m: perfNow, t: dateNow, estimated: true };
  return { m: eventTimeStamp, t: dateNow - delay };
}

export function measure(a, b) {
  const dm = round3(b.m - a.m);
  const dt = round3(b.t - a.t);
  if (a.page === b.page && !a.estimated && !b.estimated && round3(Math.abs(dm - dt)) <= CLOCK_TOLERANCE_MS) {
    return { ms: dm, flagged: false };
  }
  return { ms: dt, flagged: true };
}

// 段階2aの記録表示用。records は { n, driver, kind, m, t, page, estimated? } の時系列。
// fromLap: 同じ人の直前のラップ押下からの時間。drift: その区間の m の差と t の差の開き(同じページのみ)
export function pressInfo(records, record) {
  const prior = records.filter((r) => r.n < record.n && r.driver === record.driver);
  const lap = prior.findLast((r) => r.kind === 'lap');
  const same = prior.findLast((r) => r.kind === record.kind);
  return {
    fromLap: lap ? measure(lap, record) : null,
    drift: lap && lap.page === record.page ? round3(record.m - lap.m - (record.t - lap.t)) : null,
    quick: Boolean(same && same.page === record.page && record.m - same.m <= DOUBLE_PRESS_MS),
  };
}

function activeVoids(events) {
  const restored = new Set(events.filter((e) => e.type === 'restore').map((e) => e.target));
  return events.filter((e) => e.type === 'void' && !restored.has(e.id));
}

function activeEvents(events) {
  const voided = new Set(activeVoids(events).map((v) => v.target));
  return events.filter((e) => e.type !== 'void' && e.type !== 'restore' && !voided.has(e.id));
}

const concerns = (e, driver) => (e.type === 'startAll' ? e.drivers.includes(driver) : e.driver === driver);

// その人の、最後に未開始へ戻した後の記録
function sinceReset(events, driver) {
  const mine = activeEvents(events).filter((e) => concerns(e, driver));
  const reset = mine.findLast((e) => e.type === 'resetDriver');
  return reset ? mine.filter((e) => e.id > reset.id) : mine;
}

const isStarted = (events, driver) => sinceReset(events, driver).some((e) => e.type === 'lap' || e.type === 'startAll');

const hasLaterPress = (events, driver, id) =>
  activeEvents(events).some((e) => e.id > id && (e.type === 'lap' || e.type === 'sector') && e.driver === driver);

const hasLaterMeasurement = (events, driver, id) =>
  activeEvents(events).some((e) => e.id > id && MEASUREMENTS.includes(e.type) && concerns(e, driver));

const hasLaterReset = (events, driver, id) =>
  activeEvents(events).some((e) => e.id > id && e.type === 'resetDriver' && e.driver === driver);

// 取消ボタンが消す操作。消せるものが無ければ null
export function undoTarget(events, driver) {
  const last = sinceReset(events, driver).findLast((e) => MEASUREMENTS.includes(e.type));
  if (!last) return null;
  if (last.type === 'startAll' && last.drivers.some((d) => hasLaterPress(events, d, last.id))) return null;
  return last;
}

function canRestore(events, voidEvent) {
  const target = events.find((e) => e.id === voidEvent.target);
  if (target.type === 'stop') return false;
  const affected = target.type === 'startAll' ? target.drivers : [target.driver];
  const voids = activeVoids(events);
  return affected.every((driver) => {
    const latest = voids.findLast((v) => concerns(events.find((e) => e.id === v.target), driver));
    // 取消の後に未開始へ戻していたら、戻しても記録が見えないので戻せない
    return (
      latest.id === voidEvent.id &&
      !hasLaterMeasurement(events, driver, voidEvent.id) &&
      !hasLaterReset(events, driver, voidEvent.id)
    );
  });
}

// 戻すボタンが戻す取消。戻せるものが無ければ null
export function redoTarget(events, driver) {
  const latest = activeVoids(events).findLast((v) => concerns(events.find((e) => e.id === v.target), driver));
  return latest && canRestore(events, latest) ? latest : null;
}

// 拒否する理由。受け付けるなら null
function rejection(session, events, op) {
  const active = activeEvents(events);
  const stopped = active.some((e) => e.type === 'stop');
  const validDriver = Number.isInteger(op.driver) && op.driver >= 0 && op.driver < session.drivers;

  switch (op.type) {
    case 'lap':
    case 'sector': {
      if (stopped) return 'stopped';
      if (!validDriver) return 'badDriver';
      if (op.type === 'sector' && session.sectors === 1) return 'noSector';
      if (op.type === 'sector' && !isStarted(events, op.driver)) return 'notStarted';
      const prev = sinceReset(events, op.driver).findLast((e) => e.type === op.type);
      if (!prev) return null;
      // 二重押しとして拒否するのは、同じページで2つの時計がそろって2秒以内を指す時だけ。
      // 時計が食い違う時とページをまたぐ時は残し、その周は measure で要確認になる
      if (prev.page !== op.page) return null;
      const dm = round3(op.m - prev.m);
      const agree = round3(Math.abs(dm - round3(op.t - prev.t))) <= CLOCK_TOLERANCE_MS;
      return agree && dm <= DOUBLE_PRESS_MS ? 'tooSoon' : null;
    }
    case 'startAll':
      if (stopped) return 'stopped';
      for (let d = 0; d < session.drivers; d++) if (isStarted(events, d)) return 'alreadyStarted';
      return null;
    case 'resetDriver':
      if (!validDriver) return 'badDriver';
      return isStarted(events, op.driver) ? null : 'notStarted';
    case 'stop':
      return stopped ? 'stopped' : null;
    case 'void': {
      const target = active.find((e) => e.id === op.target);
      if (!target) return 'noTarget';
      if (target.type === 'stop') return null; // 再開
      if (target.type === 'resetDriver') return hasLaterMeasurement(events, target.driver, target.id) ? 'dependent' : null;
      if (target.type === 'startAll') {
        // 取消ボタンが誰かに出しているものだけ受け付ける
        return target.drivers.some((d) => undoTarget(events, d)?.id === target.id) ? null : 'dependent';
      }
      if (target.type === 'lap' || target.type === 'sector') {
        return undoTarget(events, target.driver)?.id === target.id ? null : 'notLatest';
      }
      return 'noTarget';
    }
    case 'restore': {
      const voidEvent = activeVoids(events).find((v) => v.id === op.target);
      if (!voidEvent) return 'noTarget';
      return canRestore(events, voidEvent) ? null : 'dependent';
    }
    case 'setExcluded': {
      const lap = compute(session, events).drivers.flatMap((d) => d.laps).find((l) => l.id === op.target);
      if (!lap) return 'noTarget';
      return lap.backward && !op.value ? 'backward' : null; // 時計が戻った周は集計に戻せない
    }
    default:
      return 'unknown';
  }
}

// 操作を1件足す。拒否した操作は一覧に入れない
export function apply(session, events, op) {
  const reason = rejection(session, events, op);
  if (reason) return { ok: false, reason, events };
  const stored = { ...op, id: events.length ? events[events.length - 1].id + 1 : 1 };
  if (stored.type === 'startAll') stored.drivers = Array.from({ length: session.drivers }, (_, d) => d);
  return { ok: true, events: [...events, stored] };
}

function colorFor(cs, personalBest, overallBest, multi) {
  if (multi && (overallBest === null || cs < overallBest)) return 'purple';
  if (personalBest === null || cs <= personalBest) return 'green';
  return cs - personalBest < 10 ? 'yellow' : 'red';
}

const minOf = (a, b) => (a === null ? b : Math.min(a, b));

export function compute(session, events) {
  const multi = session.drivers >= 2;
  const splitCount = session.sectors > 1 ? session.sectors : 0;
  const drivers = Array.from({ length: session.drivers }, () => ({ start: null, marks: [], laps: [] }));
  const excluded = new Map();
  let stopped = false;

  const split = (start, ends) => {
    let from = start;
    return ends.map((to) => {
      const { ms, flagged } = measure(from, to);
      from = to;
      return { ms, cs: toCs(ms), flagged, color: null };
    });
  };

  for (const e of activeEvents(events)) {
    const d = drivers[e.driver];
    if (e.type === 'startAll') {
      for (const i of e.drivers) Object.assign(drivers[i], { start: e, marks: [] });
    } else if (e.type === 'lap') {
      if (d.start) {
        const sectors = splitCount && d.marks.length === splitCount - 1 ? split(d.start, [...d.marks, e]) : null;
        const { ms, flagged } = measure(d.start, e);
        // 周か区間が負なら、周の途中で時計が戻っている。周タイムも正しくない
        const backward = ms < 0 || Boolean(sectors?.some((s) => s.ms < 0));
        d.laps.push({
          id: e.id,
          ms,
          cs: toCs(ms),
          flagged: flagged || backward || Boolean(sectors?.some((s) => s.flagged)),
          backward,
          excluded: false,
          sectors,
          color: null,
          diff: null,
        });
      }
      Object.assign(d, { start: e, marks: [] });
    } else if (e.type === 'sector') {
      if (d.start) d.marks.push(e);
    } else if (e.type === 'resetDriver') {
      Object.assign(d, { start: null, marks: [], laps: [] });
    } else if (e.type === 'setExcluded') {
      excluded.set(e.target, e.value);
    } else if (e.type === 'stop') {
      stopped = true;
    }
  }

  // 色は、その周より前に確定した周(除外中の周を除く。要確認でも一覧で復帰した周は含む)と比べる
  const bests = drivers.map(() => ({ lap: null, sectors: Array(splitCount).fill(null) }));
  const overall = { lap: null, sectors: Array(splitCount).fill(null) };
  const paint = (sector, i, mine) => {
    sector.color = colorFor(sector.cs, mine.sectors[i], overall.sectors[i], multi);
  };

  const ordered = drivers.flatMap((d, i) => d.laps.map((lap) => ({ lap, i }))).sort((a, b) => a.lap.id - b.lap.id);
  for (const { lap, i } of ordered) {
    // 要確認の周は最初から除外。利用者が一覧で戻した時だけ集計に入る
    lap.excluded = lap.backward || (excluded.get(lap.id) ?? lap.flagged);
    if (lap.excluded) continue;
    const mine = bests[i];
    lap.color = colorFor(lap.cs, mine.lap, overall.lap, multi);
    lap.diff = mine.lap === null ? null : lap.cs - mine.lap;
    lap.sectors?.forEach((s, k) => paint(s, k, mine));
    mine.lap = minOf(mine.lap, lap.cs);
    overall.lap = minOf(overall.lap, lap.cs);
    lap.sectors?.forEach((s, k) => {
      mine.sectors[k] = minOf(mine.sectors[k], s.cs);
      overall.sectors[k] = minOf(overall.sectors[k], s.cs);
    });
  }

  return {
    stopped,
    overallBestCs: overall.lap,
    drivers: drivers.map((d, i) => {
      const running = d.start ? split(d.start, d.marks) : [];
      // 走行中の区間の色は暫定。押し過ぎた分には色を付けない
      running.forEach((s, k) => k < splitCount - 1 && !s.flagged && paint(s, k, bests[i]));
      const complete = splitCount > 0 && bests[i].sectors.every((cs) => cs !== null);
      return {
        lapStart: d.start,
        running,
        laps: d.laps,
        bestCs: bests[i].lap,
        sectorBestCs: bests[i].sectors,
        theoreticalCs: complete ? bests[i].sectors.reduce((sum, cs) => sum + cs, 0) : null,
      };
    }),
  };
}

function selftest() {
  let count = 0;
  const eq = (actual, expected, name) => {
    count++;
    const a = JSON.stringify(actual);
    const b = JSON.stringify(expected);
    if (a !== b) throw new Error(`${name}: expected ${b}, got ${a}`);
  };

  // 時刻は秒で書く
  const at = (sec, extra = {}) => ({ t: 1_800_000_000_000 + sec * 1000, m: 5000 + sec * 1000, page: 1, ...extra });
  const make = (drivers, sectors) => {
    const session = { drivers, sectors };
    const run = { events: [] };
    run.try = (type, sec, extra = {}) => {
      const result = apply(session, run.events, { type, ...at(sec), ...extra });
      run.events = result.events;
      return result.ok ? 'ok' : result.reason;
    };
    run.do = (type, sec, extra = {}) => {
      eq(run.try(type, sec, extra), 'ok', `${type}@${sec}`);
      return run.events[run.events.length - 1].id;
    };
    run.lap = (sec, driver = 0) => run.do('lap', sec, { driver });
    run.sector = (sec, driver = 0) => run.do('sector', sec, { driver });
    run.state = () => compute(session, run.events);
    run.laps = (driver = 0) => run.state().drivers[driver].laps;
    return run;
  };
  const cs = (laps) => laps.map((l) => l.cs);

  // 終了と再開。終了中の押下は拒否し、時間は差し引かない
  let r = make(1, 2);
  r.lap(0);
  r.sector(8);
  const stopId = r.do('stop', 10);
  eq(r.try('sector', 25, { driver: 0 }), 'stopped', '終了中の区間');
  eq(r.try('lap', 25, { driver: 0 }), 'stopped', '終了中のラップ');
  eq(r.state().stopped, true, '終了中');
  const resumeId = r.do('void', 30, { target: stopId });
  eq(r.try('restore', 31, { target: resumeId }), 'dependent', '再開は戻せない');
  r.lap(50);
  eq(cs(r.laps()), [5000], '周50.00');
  eq(r.laps()[0].sectors.map((s) => s.cs), [800, 4200], '区間8.00と42.00');

  // 取消と戻し
  r = make(1, 1);
  r.lap(0);
  let lapId = r.lap(10);
  const voidId = r.do('void', 11, { target: lapId });
  eq(cs(r.laps()), [], '取消中は完了周なし');
  eq(redoTarget(r.events, 0)?.id, voidId, '戻せる取消');
  r.do('restore', 12, { target: voidId });
  eq(cs(r.laps()), [1000], '戻すと10.00');
  eq(r.try('sector', 20, { driver: 0 }), 'noSector', '区間数1');

  // 最新でない操作は取り消せない
  r = make(1, 2);
  const firstLap = r.lap(0);
  r.sector(5);
  r.lap(10);
  eq(r.try('void', 11, { target: firstLap }), 'notLatest', '最初のlapのvoid');

  // 全員スタート
  r = make(2, 1);
  let startId = r.do('startAll', 0);
  eq(undoTarget(r.events, 1)?.id, startId, '押す前は取り消せる');
  r.lap(10, 0);
  eq(r.try('void', 11, { target: startId }), 'dependent', 'lapの後のstartAllのvoid');
  eq(undoTarget(r.events, 1), null, '他の人の取消でも消せない');
  eq(r.try('startAll', 12), 'alreadyStarted', '開始済みで全員スタート');

  // 全員スタートを取り消した後は、先に全員スタートを戻す
  r = make(2, 1);
  startId = r.do('startAll', 0);
  lapId = r.lap(10, 0);
  const voidLap = r.do('void', 11, { target: lapId });
  const voidStart = r.do('void', 12, { target: startId });
  eq(r.try('restore', 13, { target: voidLap }), 'dependent', '順番を飛ばした戻し');
  r.do('restore', 14, { target: voidStart });
  r.do('restore', 15, { target: voidLap });
  eq(cs(r.laps(0)), [1000], '順に戻すと10.00');

  // 取消の後に押したら戻せない
  r = make(1, 1);
  r.lap(0);
  lapId = r.lap(10);
  const stale = r.do('void', 11, { target: lapId });
  r.lap(22);
  eq(r.try('restore', 23, { target: stale }), 'dependent', '新しい計測の後の戻し');
  eq(redoTarget(r.events, 0), null, '戻せる取消なし');

  // 除外は閉じたlapに付き、そのlapと一緒に休眠する
  r = make(1, 1);
  r.lap(0);
  lapId = r.lap(10);
  r.do('setExcluded', 11, { target: lapId, value: true });
  eq(r.laps()[0].excluded, true, '除外');
  eq(r.state().drivers[0].bestCs, null, '除外はベストに入れない');
  r.do('void', 12, { target: lapId });
  r.lap(22);
  eq([cs(r.laps()), r.laps()[0].excluded], [[2200], false], '22秒の周は除外されない');
  eq(r.try('setExcluded', 23, { target: lapId, value: true }), 'noTarget', '取消中のlapは除外できない');

  // 色の境目
  const second = (first, next, drivers = 1) => {
    const run = make(drivers, 1);
    run.lap(0);
    run.lap(first);
    run.lap(first + next);
    return run.laps()[1].color;
  };
  eq(second(10.0, 10.099), 'yellow', '10.000の次が10.099');
  eq(second(10.009, 10.108), 'red', '10.009の次が10.108');
  eq(second(10.0, 10.0), 'green', '同じタイムは緑');

  r = make(2, 1);
  r.lap(0, 0);
  r.lap(1, 1);
  r.lap(10, 0);
  r.lap(11, 1);
  eq([r.laps(0)[0].color, r.laps(1)[0].color], ['purple', 'green'], '同タイムは紫にしない');
  eq(second(10, 9), 'green', '1人の時は紫なし');
  eq(second(10, 9, 2), 'purple', '2人以上は全員ベストを下回ると紫');

  // 区間の押し忘れと理論ベスト
  r = make(1, 2);
  r.lap(0);
  r.lap(9);
  r.sector(14.009);
  r.lap(19.018);
  const d = r.state().drivers[0];
  eq([d.bestCs, d.theoreticalCs], [900, 1000], 'ベスト9.00、理論ベスト10.00');
  eq(d.laps[0].sectors, null, '押し忘れの周は区間が無効');
  eq(d.theoreticalCs <= d.laps[1].cs, true, '理論ベストは全区間が有効な周のベスト以下');

  // 区間の押し過ぎ
  r = make(1, 2);
  r.lap(0);
  r.sector(3);
  r.sector(6);
  eq(r.state().drivers[0].running.map((s) => s.color), ['green', null], '走行中の押し過ぎは色なし');
  r.lap(10);
  eq([cs(r.laps()), r.laps()[0].sectors, r.state().drivers[0].theoreticalCs], [[1000], null, null], '周だけ有効');

  // 1人の未開始戻しとその戻し
  r = make(2, 1);
  r.lap(0, 0);
  r.lap(10, 0);
  const resetId = r.do('resetDriver', 11, { driver: 0 });
  eq([cs(r.laps()), r.state().drivers[0].lapStart], [[], null], '未開始に戻る');
  eq(undoTarget(r.events, 0), null, '戻す前の記録は取り消せない');
  const unreset = r.do('void', 12, { target: resetId });
  eq(cs(r.laps()), [1000], '未開始戻しを戻す');
  r.do('restore', 13, { target: unreset });
  r.lap(14, 0);
  eq(r.try('void', 15, { target: resetId }), 'dependent', '計測の後は戻せない');

  // 2秒以内の再押下
  r = make(1, 1);
  r.lap(0);
  eq(r.try('lap', 2, { driver: 0 }), 'tooSoon', '2.000秒は無視');
  eq(r.try('lap', 2.001, { driver: 0 }), 'ok', '2.001秒は受付');

  // 時計の食い違いと再読み込み
  const from = { t: 1000, m: 500, page: 1 };
  eq(measure(from, { t: 33000, m: 30500, page: 1 }), { ms: 32000, flagged: true }, 'mが30.000、tが32.000');
  eq(measure(from, { t: 31020, m: 30500, page: 1 }), { ms: 30000, flagged: false }, '開き20msはm');
  eq(measure(from, { t: 31021, m: 30500, page: 1 }), { ms: 30021, flagged: true }, '開き21msは要確認');
  eq(measure(from, { t: 31000, m: 500, page: 2 }), { ms: 30000, flagged: true }, 'pageが違う');

  r = make(1, 1);
  r.lap(0);
  r.do('lap', 32, { driver: 0, m: 35000 });
  eq([cs(r.laps()), r.laps()[0].flagged, r.state().drivers[0].bestCs], [[3200], true, null], '要確認は集計から外す');
  r.do('setExcluded', 40, { target: r.laps()[0].id, value: false });
  eq([r.laps()[0].flagged, r.state().drivers[0].bestCs, r.laps()[0].color], [true, 3200, 'green'], '一覧で戻すと入る');

  // 再読み込み後に端末時計が戻っていても、押下は受け付ける
  r = make(1, 1);
  r.lap(100);
  eq(r.try('lap', 40, { driver: 0, page: 2 }), 'ok', '時計が戻った後の押下');
  eq(r.laps()[0].flagged, true, '要確認になる');

  // 小数の誤差。引き算が10秒をわずかに下回る組を探して使う
  let a = 0.1;
  while ((a + 10000) - a >= 10000 && a < 100000) a += 0.7;
  eq((a + 10000) - a < 10000, true, '誤差が出る組がある');
  eq(toCs((a + 10000) - a), 1000, '10.00のまま');

  // 押下の時刻の補正
  eq(stampPress(900, 1000, 5000), { m: 900, t: 4900 }, '遅れを引く');
  eq(stampPress(1100, 1000, 5000), { m: 1000, t: 5000 }, '差が負');
  eq(stampPress(0, 1000, 5000), { m: 0, t: 4000 }, '差がちょうど1000msは補正');
  eq(stampPress(0, 1001, 5000), { m: 1001, t: 5000, estimated: true }, '差が1000ms超は印');
  eq(measure(from, { t: 32200, m: 31700, page: 1, estimated: true }), { ms: 31200, flagged: true }, '補正を諦めた端は要確認');

  // 未開始戻しの後ろに隠れた取消は戻せない
  r = make(1, 1);
  r.lap(0);
  lapId = r.lap(10);
  const hidden = r.do('void', 11, { target: lapId });
  const hiddenReset = r.do('resetDriver', 12, { driver: 0 });
  eq(redoTarget(r.events, 0), null, '未開始戻しの前の取消は戻すに出ない');
  eq(r.try('restore', 13, { target: hidden }), 'dependent', '未開始戻しの前の取消は戻せない');
  const unhide = r.do('void', 14, { target: hiddenReset });
  eq(redoTarget(r.events, 0)?.id, unhide, '戻すは未開始戻しの取消を指す');
  eq(r.try('restore', 15, { target: hidden }), 'dependent', '古い取消は飛ばせない');

  // 取消ボタンに出ない全員スタートは、直接 void しても拒否する
  r = make(2, 1);
  const oldStart = r.do('startAll', 0);
  r.do('resetDriver', 1, { driver: 0 });
  r.do('resetDriver', 2, { driver: 1 });
  eq(r.try('void', 3, { target: oldStart }), 'dependent', '全員が未開始に戻った後の全員スタート');
  r.do('startAll', 4);
  eq(r.try('void', 5, { target: oldStart }), 'dependent', '後に全員スタートがある古い全員スタート');

  // 時計が食い違う再押下とページをまたぐ再押下は残し、要確認にする
  r = make(1, 1);
  r.lap(0);
  eq(r.try('lap', 10, { driver: 0, m: 6000 }), 'ok', '同じページでmの差1秒、tの差10秒');
  eq(r.laps()[0].flagged, true, '食い違いは要確認');
  r = make(1, 1);
  r.lap(0);
  eq(r.try('lap', 1, { driver: 0, page: 2 }), 'ok', 'ページをまたぐ1秒後の押下');
  eq(r.laps()[0].flagged, true, 'ページをまたぐ周は要確認');
  r = make(1, 2);
  r.lap(0);
  r.sector(5);
  eq(r.try('sector', 7, { driver: 0 }), 'tooSoon', '区間の2.000秒は無視');
  eq(r.try('sector', 7.001, { driver: 0 }), 'ok', '区間の2.001秒は受付');

  // 補正を諦めた押下で閉じた周は要確認。固まった間の二重押しは弾く
  r = make(1, 1);
  r.lap(0);
  r.do('lap', 31.2, { driver: 0, estimated: true });
  eq(r.laps()[0].flagged, true, '補正を諦めた押下の周は要確認');
  eq(r.try('lap', 31.25, { driver: 0, estimated: true }), 'tooSoon', '固まった間の二重押し');

  // 周か区間が負なら一覧で復帰できない
  r = make(1, 1);
  r.lap(100);
  r.do('lap', 40, { driver: 0, page: 2 });
  eq(r.try('setExcluded', 41, { target: r.laps()[0].id, value: false }), 'backward', '負の周は復帰できない');
  eq([r.laps()[0].excluded, r.state().drivers[0].bestCs], [true, null], '負の周はベストに入らない');
  r = make(1, 2);
  r.lap(0);
  r.sector(50);
  r.do('lap', 30, { driver: 0, page: 2 });
  eq(r.try('setExcluded', 31, { target: r.laps()[0].id, value: false }), 'backward', '負の区間を含む周');

  // 理論ベストは複数の周の区間別最小から取り、除外の周を混ぜない
  r = make(1, 2);
  r.lap(0);
  r.sector(5);
  r.lap(12);
  r.sector(20);
  r.lap(24);
  r.sector(27);
  const exLap = r.lap(31);
  r.do('setExcluded', 32, { target: exLap, value: true });
  eq(r.state().drivers[0].theoreticalCs, 900, '区間[5,7]と[8,4]から9.00、除外の[3,4]は使わない');

  // 除外の値そのもの
  r = make(1, 1);
  r.lap(0);
  r.do('lap', 32, { driver: 0, m: 35000 });
  eq(r.laps()[0].excluded, true, '要確認は既定で除外');
  r.do('setExcluded', 40, { target: r.laps()[0].id, value: false });
  eq(r.laps()[0].excluded, false, '一覧で戻すと除外が外れる');
  r = make(1, 1);
  r.lap(0);
  lapId = r.lap(10);
  r.do('setExcluded', 11, { target: lapId, value: true });
  r.do('restore', 13, { target: r.do('void', 12, { target: lapId }) });
  eq(r.laps()[0].excluded, true, '除外した周は取消して戻しても除外のまま');

  // 記録表示用の情報
  const rec = (n, sec, kind = 'lap', extra = {}) => ({ n, driver: 0, kind, ...at(sec), ...extra });
  const recs = [rec(1, 0), rec(2, 5, 'sector'), rec(3, 6, 'sector', { driver: 1 }), rec(4, 30, 'lap', { m: 35003 }), rec(5, 31)];
  eq(pressInfo(recs, recs[0]), { fromLap: null, drift: null, quick: false }, '最初の押下');
  eq(pressInfo(recs, recs[1]), { fromLap: { ms: 5000, flagged: false }, drift: 0, quick: false }, '区間はラップから');
  eq(pressInfo(recs, recs[2]), { fromLap: null, drift: null, quick: false }, '別の人の記録は使わない');
  eq(pressInfo(recs, recs[3]), { fromLap: { ms: 30003, flagged: false }, drift: 3, quick: false }, 'mとtの開き');
  eq(pressInfo(recs, recs[4]).quick, true, '2秒以内の印');
  eq(pressInfo(recs, rec(6, 40, 'lap', { page: 2 })).drift, null, 'ページが違えば開きは出さない');

  console.log(`selftest: ${count} checks passed`);
}

if (typeof process !== 'undefined' && process.argv[1]?.endsWith('timing.js') && process.argv.includes('--selftest')) {
  selftest();
}
