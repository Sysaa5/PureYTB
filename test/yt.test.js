'use strict';

const test = require('node:test');
const assert = require('node:assert');
const YT = require('../lib/yt');

const ID = 'dQw4w9WgXcQ';

const videos = [
  ID,
  `  ${ID}  `,
  `"${ID}"`,
  `https://www.youtube.com/watch?v=${ID}`,
  `https://www.youtube.com/watch?v=${ID}&list=RD${ID}&index=2`,
  `https://www.youtube.com/watch?app=desktop&v=${ID}`,
  `https://youtu.be/${ID}`,
  `https://youtu.be/${ID}?t=42`,
  `https://www.youtube.com/live/${ID}`,
  `https://www.youtube.com/live/${ID}?feature=share`,
  `https://www.youtube.com/embed/${ID}?autoplay=1`,
  `https://www.youtube.com/shorts/${ID}`,
  `https://m.youtube.com/watch?v=${ID}`,
  `https://music.youtube.com/watch?v=${ID}`,
  `www.youtube.com/watch?v=${ID}`,
  `youtube.com/live/${ID}`,
  `youtu.be/${ID}`,
  `//www.youtube.com/watch?v=${ID}`,
  `看这个直播 https://youtu.be/${ID} 很精彩`,
  `（https://www.youtube.com/live/${ID}）`,
];

for (const input of videos) {
  test(`视频: ${input}`, () => {
    const t = YT.parseTarget(input);
    assert.ok(t, '应能识别');
    assert.strictEqual(t.kind, 'video');
    assert.strictEqual(t.id, ID);
  });
}

const channels = [
  ['@SomeChannel', 'https://www.youtube.com/@SomeChannel'],
  ['@SomeChannel/live', 'https://www.youtube.com/@SomeChannel'],
  ['@SomeChannel/streams', 'https://www.youtube.com/@SomeChannel'],
  ['  @SomeChannel/live ', 'https://www.youtube.com/@SomeChannel'],
  ['https://www.youtube.com/@SomeChannel', 'https://www.youtube.com/@SomeChannel'],
  ['https://www.youtube.com/@SomeChannel/live', 'https://www.youtube.com/@SomeChannel'],
  ['https://www.youtube.com/@SomeChannel/live?feature=share', 'https://www.youtube.com/@SomeChannel'],
  ['https://m.youtube.com/@SomeChannel/live', 'https://www.youtube.com/@SomeChannel'],
  ['channel/UCabc1234567890', 'https://www.youtube.com/channel/UCabc1234567890'],
  ['https://www.youtube.com/channel/UCabc1234567890/live', 'https://www.youtube.com/channel/UCabc1234567890'],
  ['https://www.youtube.com/c/SomeName/streams', 'https://www.youtube.com/c/SomeName'],
  ['https://www.youtube.com/user/SomeName/live', 'https://www.youtube.com/user/SomeName'],
];

for (const [input, expected] of channels) {
  test(`频道: ${input}`, () => {
    const t = YT.parseTarget(input);
    assert.ok(t, '应能识别');
    assert.strictEqual(t.kind, 'channel');
    assert.strictEqual(t.channelUrl, expected);
  });
}

const bad = ['', '   ', 'hello world', 'https://example.com/watch?v=' + ID, 'https://www.youtube.com/', 'abc'];
for (const input of bad) {
  test(`无法识别: ${JSON.stringify(input)}`, () => {
    assert.strictEqual(YT.parseTarget(input), null);
  });
}

test('clean 去掉粘贴带来的杂质', () => {
  assert.strictEqual(YT.clean('  <https://a.example/x>  '), 'https://a.example/x');
  assert.strictEqual(YT.clean('\uFEFFabc'), 'abc');
});
