// 宿舍出勤 · 手机端同步状态机离线回归（不联网、不启动服务、不读真实数据）。
// 用法：在 dorm-attendance 目录跑 `node tests/test_cloud_sync.mjs`
// 做法：读取 index.html 的内联脚本，在 node:vm 里用假时钟 / 假存储 / 假网络执行整页逻辑，
// 只操作虚构的作业与云端设置；断言失败即退出码 1。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const SRC = readFileSync(new URL('../index.html', import.meta.url), 'utf8').replace(/\r\n?/g, '\n');
const script = SRC.match(/<script>([\s\S]*?)<\/script>/)[1];
assert(script, '找不到内联脚本');
const lastClose = script.lastIndexOf('})();');
assert(lastClose > 0, '找不到脚本 IIFE 结束标记');
const EXPOSE = [
  'window.__test = {',
  '  getDb: function(){ return db; },',
  '  getState: function(){ return { DB_STATE: DB_STATE, DB_FRESH: DB_FRESH, DB_WRITE_OK: DB_WRITE_OK,',
  '    cloud: cloudCfg, rev: _cloudRev, failures: _cloudFailures, busy: _cloudBusy,',
  '    pending: _cloudPending, now: Date.now() }; },',
  '  cloudSyncNow: cloudSyncNow,',
  '  cloudStatusText: cloudStatusText,',
  '  completeHomework: completeHomework,',
  '  adoptRestoredDb: adoptRestoredDb,',
  '  resetAllData: resetAllData,',
  '  loadDb: loadDb',
  '};',
  ''
].join('\n');
const CODE = script.slice(0, lastClose) + EXPOSE + script.slice(lastClose);

const DB_KEY = 'dormAttendance.v1';
const CLOUD_KEY = 'dormAttendance.cloud';
const EPOCH = 1767225600000; // 2026-01-01T00:00:00Z，仅作假时钟基准

function baseDb(homework = []) {
  return {
    version: 1,
    config: { semesterStart: '2026-09-07', teachingWeeks: 17, totalWeeks: 19,
      periodNames: ['上午一', '上午二', '下午一', '下午二', '晚上'],
      periodTimes: ['08:00-09:40', '10:10-11:50', '14:20-16:00', '16:30-18:10', '19:00-20:40'] },
    members: [{ id: 'm1', name: '甲', color: '#2563eb' }, { id: 'm2', name: '乙', color: '#0891b2' }],
    courses: [], overrides: {}, attendance: {}, dorm: {}, courseNotes: {}, dayNotes: {},
    homework
  };
}
const ITEM = { id: 'hw1', course: '通用课程', title: '虚构作业', due: '2030-01-02',
  note: '', done: false, doneAt: 0, createdAt: 1, remindAt: '2030-01-01 20:00' };
const CLOUD_A = { url: 'https://a.example/api/homework', token: 'tok-a', pushTimes: ['21:30'] };
const CLOUD_B = { url: 'https://b.example/api/homework', token: 'tok-b', pushTimes: ['21:30'] };

function makeSession({ db, cloud, quota = false, quotaAll = false, readFail = false } = {}) {
  const memory = new Map();
  if (db !== undefined) memory.set(DB_KEY, typeof db === 'string' ? db : JSON.stringify(db));
  if (cloud !== undefined) memory.set(CLOUD_KEY, typeof cloud === 'string' ? cloud : JSON.stringify(cloud));
  const clock = { time: 0 };
  const timers = new Map();
  let timerSeq = 0;
  const requests = [];
  const elements = new Map();
  const timerErrors = [];

  function el(id) {
    if (!elements.has(id)) elements.set(id, { id, innerHTML: '', value: '', style: {},
      classList: { add() {}, remove() {} }, querySelector() { return null; } });
    return elements.get(id);
  }

  class FakeSignal {
    constructor() { this.aborted = false; this.listeners = []; }
    addEventListener(ev, fn) { if (ev === 'abort') this.listeners.push(fn); }
  }
  class FakeAbortController {
    constructor() { this.signal = new FakeSignal(); }
    abort() {
      if (this.signal.aborted) return;
      this.signal.aborted = true;
      for (const fn of this.signal.listeners) fn();
    }
  }

  const sandbox = {
    console,
    document: {
      getElementById(id) {
        if (['topbar', 'tabbar', 'view', 'sheetRoot'].includes(id)) return el(id);
        return elements.has(id) ? elements.get(id) : null;
      },
      documentElement: { innerHTML: '' },
      createElement: () => ({ click() {}, style: {} }),
      body: { appendChild() {}, removeChild() {} }
    },
    navigator: {},
    location: { protocol: 'https:', hash: '', pathname: '/index.html', replace() {} },
    alert() {}, confirm() { return true; },
    addEventListener() {}, scrollTo() {}, scrollY: 0, innerHeight: 800,
    requestAnimationFrame() { return 0; },
    AbortController: FakeAbortController,
    localStorage: {
      getItem(k) { if (readFail) throw new Error('synthetic read failure'); return memory.has(k) ? memory.get(k) : null; },
      setItem(k, v) {
        if ((quotaAll || quota) && k === DB_KEY) throw new Error('QuotaExceededError');
        if (quotaAll) throw new Error('QuotaExceededError');
        memory.set(k, String(v));
      },
      removeItem(k) { memory.delete(k); }
    },
    setTimeout(fn, ms) {
      const id = ++timerSeq;
      timers.set(id, { at: clock.time + (Number(ms) || 0), fn });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    fetch(url, opts) {
      return new Promise((resolve, reject) => {
        const req = { at: clock.time, url, headers: opts.headers, body: JSON.parse(opts.body),
          resolve, reject, aborted: false };
        if (opts.signal) {
          opts.signal.addEventListener('abort', () => {
            req.aborted = true;
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }
        requests.push(req);
      });
    }
  };
  class FakeDate extends Date {
    constructor(...args) { if (args.length === 0) super(EPOCH + clock.time); else super(...args); }
    static now() { return EPOCH + clock.time; }
  }
  sandbox.Date = FakeDate;
  sandbox.window = sandbox;
  runInNewContext(CODE, sandbox, { timeout: 5000 });
  const app = sandbox.window.App;
  const test = sandbox.window.__test;
  assert(app && test, '脚本未暴露 App / __test');

  async function flush(n = 6) {
    for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve));
  }
  async function advance(to) {
    for (;;) {
      await flush();
      const due = [...timers.entries()].filter(([, t]) => t.at <= to)
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0]);
      if (!due.length) { clock.time = Math.max(clock.time, to); await flush(); return; }
      const [id, t] = due[0];
      timers.delete(id);
      clock.time = Math.max(clock.time, t.at);
      try { t.fn(); } catch (e) { timerErrors.push(e); }
      await flush();
    }
  }
  function reply(req, { status = 200, body, nonJson = false, defer = false } = {}) {
    assert(req, '没有可应答的请求');
    assert(!req.aborted, '请求已超时中止');
    const payload = body !== undefined ? body
      : { ok: true, count: req.body.homework.length, receivedAt: EPOCH + clock.time, prefs: { ok: true } };
    req.resolve({
      ok: status >= 200 && status < 300,
      status,
      async json() {
        if (nonJson) throw new SyntaxError('Unexpected token < in JSON');
        return payload;
      }
    });
    return defer ? Promise.resolve() : flush();
  }
  return { memory, elements, requests, app, test, advance, flush, reply, timerErrors, clock, sandbox };
}

const results = [];
function ok(name) { results.push(name); console.log('[PASS] ' + name); }
function stateOf(s) { return s.test.getState(); }
function storedDb(s) { return JSON.parse(s.memory.get(DB_KEY)); }

// 1) 慢应答：第 3 秒启动补传、第 4 秒完成、第 9 秒触发、第 10 秒旧请求返回
{
  const s = makeSession({ db: baseDb([{ ...ITEM }]), cloud: { ...CLOUD_A } });
  await s.advance(3000);
  assert.equal(s.requests.length, 1);
  assert.equal(s.requests[0].at, 3000);
  assert.equal(s.requests[0].body.homework[0].done, false);
  await s.advance(4000);
  s.app.doneHomework('hw1');
  assert.equal(storedDb(s).homework[0].done, true);
  assert.equal(storedDb(s).homework[0].remindAt, '');
  await s.advance(9000);
  assert.equal(s.requests.length, 1, '在途期间到点不能并发再发');
  await s.advance(10000);
  await s.reply(s.requests[0]);
  await s.advance(10000);
  assert.equal(s.requests.length, 2, '旧应答返回后只补发一次最新快照');
  assert.equal(s.requests[1].at, 10000);
  assert.equal(s.requests[1].body.homework[0].done, true);
  await s.reply(s.requests[1]);
  await s.advance(30000);
  assert.equal(s.requests.length, 2, '最终不再有多余请求');
  assert.equal(s.requests.at(-1).body.homework[0].done, true);
  const st = stateOf(s);
  assert.equal(st.cloud.lastOk, true);
  assert.equal(st.cloud.pending, false);
  assert.equal(storedDb(s).homework[0].done, true);
  assert.equal(s.timerErrors.length, 0);
  ok('慢应答：3s 启动 / 4s 完成 / 9s 触发 / 10s 旧应答 → 只补发一次，最后为已完成');
}

// 2) 快应答：旧请求 6 秒返回，不再等到 9 秒或重复
{
  const s = makeSession({ db: baseDb([{ ...ITEM }]), cloud: { ...CLOUD_A } });
  await s.advance(3000);
  await s.advance(4000);
  s.app.doneHomework('hw1');
  await s.advance(6000);
  await s.reply(s.requests[0]);
  await s.advance(6000);
  assert.equal(s.requests.length, 2);
  assert.equal(s.requests[1].body.homework[0].done, true);
  await s.reply(s.requests[1]);
  await s.advance(30000);
  assert.equal(s.requests.length, 2);
  assert.equal(stateOf(s).cloud.lastOk, true);
  assert.equal(stateOf(s).cloud.pending, false);
  ok('快应答：旧应答 6s 返回后补发最新一次，之后不重复');
}

// 3) 不改动：启动补传成功即结束
{
  const s = makeSession({ db: baseDb([{ ...ITEM }]), cloud: { ...CLOUD_A } });
  await s.advance(3000);
  assert.equal(s.requests.length, 1);
  await s.reply(s.requests[0]);
  await s.advance(30000);
  assert.equal(s.requests.length, 1);
  assert.equal(stateOf(s).cloud.lastOk, true);
  assert.equal(stateOf(s).cloud.pending, false);
  ok('不改动：启动补传成功一次后不再发送');
}

// 4) 重开：上个会话已落盘但未确认的完成状态，重开后补传
{
  const s1 = makeSession({ db: baseDb([{ ...ITEM }]), cloud: { ...CLOUD_A } });
  await s1.advance(3000);
  await s1.advance(4000);
  s1.app.doneHomework('hw1');
  assert.equal(JSON.parse(s1.memory.get(CLOUD_KEY)).pending, true);
  const s2 = makeSession({ db: s1.memory.get(DB_KEY), cloud: s1.memory.get(CLOUD_KEY) });
  await s2.advance(3000);
  assert.equal(s2.requests.length, 1);
  assert.equal(s2.requests[0].body.homework[0].done, true);
  await s2.reply(s2.requests[0]);
  await s2.advance(30000);
  assert.equal(s2.requests.length, 1);
  assert.equal(stateOf(s2).cloud.pending, false);
  ok('重开：未确认的已落盘改动在重开后补传一次');
}

// 5) 坏键：格式损坏 / 形状不对都保留原值、不启动补传、页面提示恢复
for (const raw of ['{', '{"homework":"bad","members":[]}', '[]']) {
  const s = makeSession({ db: raw, cloud: { ...CLOUD_A } });
  await s.advance(30000);
  assert.equal(s.requests.length, 0, '损坏数据不得自动上传');
  assert.equal(s.memory.get(DB_KEY), raw, '损坏的原始值必须原样保留');
  const view = s.elements.get('view').innerHTML;
  assert(view.includes('格式损坏') && view.includes('从备份恢复'), '页面应提示损坏与恢复入口');
  assert.equal(stateOf(s).DB_STATE, 'corrupt');
  // 损坏期间任何普通保存都不得写入
  s.app.doneHomework('hw1');
  assert.equal(s.memory.get(DB_KEY), raw);
  ok('坏键(' + raw.slice(0, 18) + ')：保留原值、禁止启动补传、提示恢复');
}

// 5b) 读取异常（localStorage.getItem 抛错）
{
  const s = makeSession({ db: baseDb([{ ...ITEM }]), cloud: { ...CLOUD_A }, readFail: true });
  await s.advance(30000);
  assert.equal(s.requests.length, 0);
  assert.equal(stateOf(s).DB_STATE, 'unreadable');
  // readFail 也会让 LS_OK 探测失败（走内存回退）；此处只验证不上传、不覆盖本地键
  assert.equal(s.memory.get(DB_KEY), JSON.stringify(baseDb([{ ...ITEM }])));
  ok('读取异常：不把读失败当首次使用，不自动上传、不覆盖已有键');
}

// 6) 配额耗尽：落盘失败只算本页可见，不安排上传、不覆盖旧落盘值
{
  const s = makeSession({ db: baseDb([{ ...ITEM }]), cloud: { ...CLOUD_A }, quota: true });
  await s.advance(3000);
  assert.equal(s.requests.length, 1);
  await s.reply(s.requests[0]);
  await s.advance(4000);
  s.app.doneHomework('hw1');
  assert.equal(storedDb(s).homework[0].done, false, '写失败时本地落盘仍是旧值');
  assert.equal(s.test.getDb().homework[0].done, true, '内存已改成完成');
  assert.equal(stateOf(s).DB_WRITE_OK, false);
  const view = s.elements.get('view').innerHTML;
  assert(view.includes('仅本页可见') && view.includes('不会上传云端'));
  await s.advance(30000);
  assert.equal(s.requests.length, 1, '写失败后不得把未落盘的完成状态传上去');
  ok('配额耗尽：不谎报落盘、提示仅本页可见、不安排上传');
}

// 7) 主动清空：正常落盘并同步空清单（仍在保护下也能解除）
{
  const s = makeSession({ db: baseDb([{ ...ITEM }]), cloud: { ...CLOUD_A } });
  await s.advance(3000);
  await s.reply(s.requests[0]);
  await s.advance(8000);
  s.test.resetAllData();
  assert.equal(storedDb(s).homework.length, 0);
  await s.advance(13000);
  assert.equal(s.requests.length, 2);
  assert.deepEqual(s.requests[1].body.homework, []);
  await s.reply(s.requests[1]);
  await s.advance(30000);
  assert.equal(stateOf(s).cloud.lastOk, true);
  assert.equal(stateOf(s).cloud.pending, false);
  ok('主动清空：明确清空后照常落盘并同步空清单');
}
{
  const raw = '{';
  const s = makeSession({ db: raw, cloud: { ...CLOUD_A } });
  await s.advance(3000);
  assert.equal(s.requests.length, 0);
  s.test.resetAllData();
  assert.equal(JSON.parse(s.memory.get(DB_KEY)).homework.length, 0);
  await s.advance(8000);
  assert.equal(s.requests.length, 1);
  assert.deepEqual(s.requests[0].body.homework, []);
  await s.reply(s.requests[0]);
  await s.advance(30000);
  assert.equal(stateOf(s).DB_STATE, 'ok');
  ok('主动清空（损坏态下）：解除保护、写入初始库并同步空清单');
}

// 8) 目标切换：旧目标的应答不能清掉新目标的待同步
{
  const s = makeSession({ db: baseDb([{ ...ITEM }]), cloud: { ...CLOUD_A } });
  await s.advance(3000);
  assert.equal(s.requests[0].url, CLOUD_A.url);
  await s.advance(5000);
  s.app.setCloudUrl(CLOUD_B.url);
  await s.reply(s.requests[0]);
  await s.advance(5000);
  assert.equal(s.requests.length, 2);
  assert.equal(s.requests[1].url, CLOUD_B.url);
  assert.equal(stateOf(s).cloud.pending, true, '旧应答返回时新目标仍待同步');
  await s.reply(s.requests[1]);
  await s.advance(30000);
  assert.equal(s.requests.length, 2);
  assert.equal(stateOf(s).cloud.lastOk, true);
  assert.equal(stateOf(s).cloud.pending, false);
  ok('目标切换：旧请求返回后不清新标记，改发新目标并最终成功');
}

// 9) 回执校验：非 JSON / ok:false / 条数不符 / HTTP 错 / 超时 / 偏好失败都不算成功
{
  const cases = [
    { name: '2xx 非 JSON', reply: { nonJson: true }, expect: /JSON/ },
    { name: '显式 ok:false', reply: { body: { ok: false, error: '服务器拒绝了这次同步' } }, expect: /拒绝/ },
    { name: '条数不一致', reply: { body: { ok: true, count: 99, receivedAt: 1 } }, expect: /条数/ },
    { name: '接收时间非法', reply: { body: { ok: true, count: 1, receivedAt: 0, prefs: { ok: true } } }, expect: /接收时间/ },
    { name: '偏好回执不完整', reply: { body: { ok: true, count: 1, receivedAt: 1, prefs: {} } }, expect: /未确认提醒时点/ },
    { name: 'HTTP 500', reply: { status: 500, body: { ok: false } }, expect: /HTTP 500/ },
    { name: '偏好保存失败', reply: { body: { ok: true, count: 1, receivedAt: 1, prefs: { ok: false, error: 'pref write failed' } } }, expect: /提醒时点保存失败/ }
  ];
  for (const c of cases) {
    const s = makeSession({ db: baseDb([{ ...ITEM }]), cloud: { ...CLOUD_A } });
    await s.advance(3000);
    await s.reply(s.requests[0], c.reply);
    const st = stateOf(s);
    assert.equal(st.cloud.lastOk, false, c.name + ' 不应记为成功');
    assert.equal(st.cloud.pending, true, c.name + ' 应保留待同步');
    assert(c.expect.test(st.cloud.lastErr), c.name + ' 错误信息应说明原因，实际：' + st.cloud.lastErr);
    ok('回执校验：' + c.name + ' → 记为失败且保留待同步');
  }
  // 超时（15 秒无响应）
  const s = makeSession({ db: baseDb([{ ...ITEM }]), cloud: { ...CLOUD_A } });
  await s.advance(3000);
  await s.advance(18000);
  assert.equal(s.requests[0].aborted, true);
  const st = stateOf(s);
  assert.equal(st.cloud.lastOk, false);
  assert.equal(st.cloud.pending, true);
  assert(/超时/.test(st.cloud.lastErr), '实际：' + st.cloud.lastErr);
  ok('回执校验：15 秒超时 → 记为失败且保留待同步');
}

// 10) 失败有限退避 + 手动补传
{
  const s = makeSession({ db: baseDb([{ ...ITEM }]), cloud: { ...CLOUD_A } });
  await s.advance(3000);
  await s.reply(s.requests[0], { status: 500, body: { ok: false } });
  assert.equal(s.requests.length, 1);
  await s.advance(8000);          // +5s 第一次自动重试
  assert.equal(s.requests.length, 2);
  await s.reply(s.requests[1], { status: 500, body: { ok: false } });
  await s.advance(23000);         // +15s
  assert.equal(s.requests.length, 3);
  await s.reply(s.requests[2], { status: 500, body: { ok: false } });
  await s.advance(83000);         // +60s
  assert.equal(s.requests.length, 4);
  await s.reply(s.requests[3], { status: 500, body: { ok: false } });
  await s.advance(300000);
  assert.equal(s.requests.length, 4, '自动重试限定 3 次，不能无限重试');
  assert.equal(stateOf(s).cloud.lastOk, false);
  assert.equal(stateOf(s).cloud.pending, true);
  s.app.cloudSyncNow();           // 手动立即补传
  await s.flush();
  assert.equal(s.requests.length, 5);
  await s.reply(s.requests[4]);
  await s.advance(300000);
  assert.equal(s.requests.length, 5);
  assert.equal(stateOf(s).cloud.lastOk, true);
  assert.equal(stateOf(s).cloud.pending, false);
  ok('失败退避：自动最多重试 3 次后停止，手动补传成功后清除待同步');
}

// 11) 偏好修改（推送时点）也进入待同步并随快照上传
{
  const s = makeSession({ db: baseDb([{ ...ITEM }]), cloud: { ...CLOUD_A } });
  await s.advance(3000);
  await s.reply(s.requests[0]);
  await s.advance(8000);
  s.app.bumpPushTime(0, 60);
  assert.equal(stateOf(s).cloud.pending, true);
  await s.advance(13000);
  assert.equal(s.requests.length, 2);
  assert.deepEqual(s.requests[1].body.prefs.pushTimes, ['22:30']);
  await s.reply(s.requests[1]);
  await s.advance(30000);
  assert.equal(stateOf(s).cloud.pending, false);
  ok('偏好修改：推送时点变更随下一次快照确认');
}

// 12) 首次使用（没有本机库）但留有旧云端设置：不清掉云端；自动不传，手动「立即同步」仍可用
{
  const s = makeSession({ cloud: { ...CLOUD_A } });
  await s.advance(30000);
  assert.equal(s.requests.length, 0, '首次使用不自动上传空清单');
  s.app.cloudSyncNow();
  await s.flush();
  assert.equal(s.requests.length, 1, '明确点「立即同步」仍可同步');
  assert.deepEqual(s.requests[0].body.homework, []);
  await s.reply(s.requests[0]);
  await s.advance(30000);
  assert.equal(stateOf(s).cloud.lastOk, true);
  ok('首次使用：不自动上传空清单覆盖远端，手动同步可用');
}

// 13) 老接收端只确认了作业：保留待办，不因回执缺字段而连续重写已收下的快照。
{
  const s = makeSession({ db: baseDb([{ ...ITEM }]), cloud: { ...CLOUD_A } });
  await s.advance(3000);
  await s.reply(s.requests[0], { body: { ok: true, count: 1, receivedAt: 1 } });
  await s.advance(300000);
  const saved = JSON.parse(s.memory.get(CLOUD_KEY));
  assert.equal(saved.lastOk, false);
  assert.match(saved.lastErr, /作业已收下.*未确认提醒时点/);
  assert.equal(saved.pending, true);
  assert.equal(saved.ackedRev, 0);
  assert.equal(s.requests.length, 1);
  s.app.cloudSyncNow();
  await s.reply(s.requests[1]);
  assert.equal(stateOf(s).cloud.pending, false);
  assert.deepEqual(s.requests[1].body.prefs, s.requests[0].body.prefs);
  ok('旧接收端没回偏好：不误清、无连续重传，配对后可手动确认');
}

// 14) 检查更新不能清空同源其他应用的缓存或注销它们的控制器。
{
  const s = makeSession({ db: baseDb([{ ...ITEM }]) });
  const w = s.sandbox, calls = [];
  const scope = 'https://web.example/dorm/';
  w.URL = URL;
  w.location.href = scope + 'index.html';
  w.location.replace = () => calls.push('reload');
  w.caches = { keys: async () => ['other'], delete: async () => calls.push('delete') };
  const other = { scope: 'https://web.example/', unregister: async () => calls.push('unregister'),
    update: async () => calls.push('foreign') };
  w.navigator.serviceWorker = { getRegistrations: async () => [other], getRegistration: async () => other };
  s.app.checkUpdate();
  await s.advance(1000);
  assert.deepEqual(calls, ['reload']);
  calls.length = 0;
  w.navigator.serviceWorker.getRegistration = async () => ({ scope, update: async () => calls.push('update') });
  s.app.checkUpdate();
  await s.advance(2000);
  assert.deepEqual(calls, ['update', 'reload']);
  calls.length = 0;
  w.navigator.serviceWorker.getRegistration = async () => ({ scope, update: async () => { throw new Error('offline'); } });
  s.app.checkUpdate();
  await s.advance(3000);
  assert.deepEqual(calls, []);
  assert.deepEqual(storedDb(s).homework[0], ITEM);
  ok('检查更新仅刷新本应用，更新失败保留现页、数据和缓存');
}

// 15) 旧页面留下的“成功”没有肯定偏好回执，不能直接亮勾，也不能仅为补证而静默覆盖。
{
  const s = makeSession({ db: baseDb([{ ...ITEM }]), cloud: { ...CLOUD_A, lastOk: true,
    lastAt: EPOCH - 1000, rev: 1, ackedRev: 1, pending: false,
    ackedTarget: CLOUD_A.url + '\n' + CLOUD_A.token } });
  await s.advance(30000);
  assert.equal(s.requests.length, 0);
  assert.doesNotMatch(s.test.cloudStatusText(), /✓/);
  assert.match(s.test.cloudStatusText(), /旧版.*提醒时点/);
  s.app.cloudSyncNow();
  await s.reply(s.requests[0]);
  const reopen = makeSession({ db: s.memory.get(DB_KEY), cloud: s.memory.get(CLOUD_KEY) });
  await reopen.advance(30000);
  assert.equal(reopen.requests.length, 0);
  assert.match(reopen.test.cloudStatusText(), /✓/);
  ok('旧版成功标记不冒充完整确认；手动确认后重开仍有效');
}

// 16) 浏览器 update() 返回并不等于新壳安装成功。只有正常激活后才刷新。
for (const state of ['redundant', 'activated']) {
  const s = makeSession({ db: baseDb([{ ...ITEM }]) });
  const w = s.sandbox, scope = 'https://web.example/dorm/';
  const worker = new EventTarget();
  worker.state = 'installing';
  let reloads = 0;
  w.URL = URL;
  w.location.href = scope;
  w.location.replace = () => reloads++;
  const reg = { scope, installing: worker, update: async () => reg };
  w.navigator.serviceWorker = { getRegistration: async () => reg };
  s.app.checkUpdate();
  await s.advance(500);
  assert.equal(reloads, 0, '安装尚未结束，不能先刷新');
  worker.state = state;
  worker.dispatchEvent(new Event('statechange'));
  await s.advance(60000);
  assert.equal(reloads, state === 'activated' ? 1 : 0);
  assert.deepEqual(s.timerErrors, []);
  ok('手动更新等待安装结论：' + state);
}

assert.equal(results.length, 28, '用例数量应与预期一致（实际 ' + results.length + '）');
console.log('\n手机端同步回归全部通过：' + results.length + ' 项');
