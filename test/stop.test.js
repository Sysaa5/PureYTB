'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { stop } = require('../lib/stop');

const hotkey = 'pureytb.bilibili.stop';

function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pureytb-test-'));
  const file = path.join(dir, 'stop.json');
  t.after(() => {
    fs.rmSync(file, { force: true });
    fs.rmdirSync(dir);
  });
  const events = [];
  let active = options.active ?? true;
  const call = async (type, data) => {
    switch (type) {
      case 'GetHotkeyList': return { hotkeys: options.missing ? [] : [hotkey] };
      case 'GetCurrentProgramScene': return { currentProgramSceneName: options.scene || '转播' };
      case 'GetStreamStatus': return options.unknown ? {} : { outputActive: active };
      case 'StopStream':
        events.push('stop');
        if (options.fail) throw new Error('停推失败');
        active = false;
        return {};
      case 'TriggerHotkeyByName': {
        assert.equal(active, false);
        assert.equal(data.hotkeyName, hotkey);
        const request = JSON.parse(fs.readFileSync(file, 'utf8'));
        assert.ok(request.id && request.expires > Date.now() / 1000);
        events.push('room');
        active = !!options.restart;
        if (options.stale) request.id = 'other';
        fs.writeFileSync(file, JSON.stringify({ ...request, result: options.result || 'stopped' }));
        return {};
      }
      default: throw new Error('意外请求 ' + type);
    }
  };
  const run = () => stop({ call, file, say() {}, clear() { events.push('clear'); } });
  return { run, events, file };
}

test('先停推，收到本次 B 站关播确认后才清空播放器', async t => {
  const f = fixture(t);
  await f.run();
  assert.deepEqual(f.events, ['stop', 'room', 'clear']);
  assert.ok(!fs.existsSync(f.file));
});

test('OBS 已停推时仍检查房间，重复执行不会再次停推', async t => {
  const f = fixture(t, { active: false, result: 'offline' });
  await f.run();
  await f.run();
  assert.deepEqual(f.events, ['room', 'clear', 'room', 'clear']);
});

for (const [name, options, reason, expected] of [
  ['缺少关播热键', { missing: true }, /未找到关播热键/, []],
  ['其他场景', { scene: '随便直播' }, /当前场景/, []],
  ['OBS 推流状态缺失', { unknown: true }, /无法确认 OBS/, []],
  ['OBS 停推报错', { fail: true }, /停推失败/, ['stop']],
  ['无法确认房间状态', { result: 'unknown' }, /未确认 B 站/, ['stop', 'room']],
  ['房间仍在直播', { result: 'unconfirmed' }, /未确认 B 站/, ['stop', 'room']],
  ['收到其他命令回执', { stale: true }, /不符/, ['stop', 'room']],
  ['OBS 重新推流', { restart: true }, /重新推流/, ['stop', 'room']],
]) {
  test(name + '时不会清空播放器', async t => {
    const f = fixture(t, options);
    await assert.rejects(f.run(), reason);
    assert.deepEqual(f.events, expected);
    assert.equal(fs.existsSync(f.file), !!options.stale);
  });
}

test('并发关播不会抢占进行中的请求', async t => {
  const f = fixture(t);
  const first = JSON.stringify({ id: 'first', expires: Date.now() / 1000 + 10 });
  fs.writeFileSync(f.file, first);
  await assert.rejects(f.run(), /正在执行/);
  assert.deepEqual(f.events, []);
  assert.equal(fs.readFileSync(f.file, 'utf8'), first);
});
