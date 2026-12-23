import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import {
  HlsError,
  downloadHls,
  inspectHlsSource,
  inspectHlsVariant,
  isMasterPlaylist,
  looksLikeAdts,
  parseAttributeList,
  parseMasterPlaylist,
  parseMediaPlaylist,
  probeHls,
  stripLeadingId3,
} from '../../lib/hls.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function response(body, { status = 200, url = 'https://cdn.test/', headers = {} } = {}) {
  const res = new Response(body, { status, headers });
  Object.defineProperty(res, 'url', { value: url, configurable: true });
  return res;
}

function fakeTs(fill, packets = 3) {
  const bytes = new Uint8Array(packets * 188);
  for (let i = 0; i < packets; i += 1) {
    bytes[i * 188] = 0x47;
    for (let j = 1; j < 188; j += 1) bytes[i * 188 + j] = (fill + i + j) & 0xff;
  }
  return bytes;
}

function concat(...arrays) {
  const length = arrays.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(length);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

function encryptAes128(data, key, iv) {
  const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
  return new Uint8Array(Buffer.concat([cipher.update(data), cipher.final()]));
}

function bytesEqual(actual, expected) {
  assert.deepEqual(Array.from(actual), Array.from(expected));
}

// ---------------------------------------------------------------------------
// 属性与基础解析
// ---------------------------------------------------------------------------

test('parseAttributeList 支持带引号的逗号与转义内容', () => {
  const attrs = parseAttributeList('BANDWIDTH=1280000,CODECS="avc1.64001f,mp4a.40.2",RESOLUTION=1280x720,NAME="高清, 主线路"');
  assert.equal(attrs.BANDWIDTH, '1280000');
  assert.equal(attrs.CODECS, 'avc1.64001f,mp4a.40.2');
  assert.equal(attrs.RESOLUTION, '1280x720');
  assert.equal(attrs.NAME, '高清, 主线路');
});

test('parseMasterPlaylist 解析变体、音轨、I-frame 跳过与相对路径', () => {
  const text = [
    '#EXTM3U',
    '#EXT-X-VERSION:4',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="中文",LANGUAGE="zh",DEFAULT=YES,URI="audio/zh.m3u8"',
    '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=420000,URI="iframe.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",FRAME-RATE=30.000,AUDIO="aud"',
    '1080p/main.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720',
    '/media/720p.m3u8',
  ].join('\n');

  assert.equal(isMasterPlaylist(text), true);
  const parsed = parseMasterPlaylist(text, 'https://cdn.example.com/hls/master.m3u8');
  assert.equal(parsed.isMaster, true);
  assert.equal(parsed.variants.length, 2);
  assert.deepEqual(parsed.variants[0], {
    bandwidth: 5000000,
    averageBandwidth: 0,
    width: 1920,
    height: 1080,
    codecs: 'avc1.640028,mp4a.40.2',
    frameRate: 30,
    audioGroup: 'aud',
    videoRange: '',
    name: '',
    url: 'https://cdn.example.com/hls/1080p/main.m3u8',
  });
  assert.equal(parsed.variants[1].url, 'https://cdn.example.com/media/720p.m3u8');
  assert.equal(parsed.audioRenditions.length, 1);
  assert.equal(parsed.audioRenditions[0].groupId, 'aud');
  assert.equal(parsed.audioRenditions[0].uri, 'https://cdn.example.com/hls/audio/zh.m3u8');
  assert.equal(parsed.audioRenditions[0].isDefault, true);
});

test('parseMediaPlaylist 解析时长、序列、MAP、BYTERANGE、KEY 与 GAP', () => {
  const text = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:6',
    '#EXT-X-MEDIA-SEQUENCE:100',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXT-X-KEY:METHOD=AES-128,URI="keys/a.key",IV=0x0000000000000000000000000000000A,KEYFORMAT="identity"',
    '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://fairplay",KEYFORMAT="com.apple.streamingkeydelivery"',
    '#EXT-X-MAP:URI="init.mp4",BYTERANGE="700@0"',
    '#EXTINF:5.5,',
    '#EXT-X-BYTERANGE:1000@700',
    'media.mp4',
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-GAP',
    '#EXTINF:4.5,',
    '#EXT-X-BYTERANGE:900',
    'media.mp4',
  ].join('\n');
  const parsed = parseMediaPlaylist(text, 'https://cdn.example.com/vod/index.m3u8');
  assert.equal(parsed.isMaster, false);
  assert.equal(parsed.endList, false);
  assert.equal(parsed.mediaSequence, 100);
  assert.equal(parsed.targetDuration, 6);
  assert.equal(parsed.playlistType, 'VOD');
  assert.equal(parsed.segments.length, 2);
  assert.equal(parsed.segments[0].sequence, 100);
  assert.equal(parsed.segments[0].duration, 5.5);
  assert.equal(parsed.segments[0].url, 'https://cdn.example.com/vod/media.mp4');
  assert.deepEqual(parsed.segments[0].byteRange, { start: 700, end: 1699, length: 1000 });
  // 同时存在 identity 与 DRM KEY 时选择 identity。
  assert.equal(parsed.segments[0].key.method, 'AES-128');
  assert.equal(parsed.segments[0].key.keyFormat, 'identity');
  assert.equal(parsed.segments[0].key.uri, 'https://cdn.example.com/vod/keys/a.key');
  assert.equal(parsed.segments[0].map.url, 'https://cdn.example.com/vod/init.mp4');
  assert.deepEqual(parsed.segments[0].map.byteRange, { start: 0, end: 699, length: 700 });
  assert.equal(parsed.segments[0].map.key.keyFormat, 'identity');
  assert.equal(parsed.segments[1].byteRange.start, 1700, '省略 @offset 时接续同一 URI 的上一次区间');
  assert.deepEqual(parsed.segments[1].byteRange, { start: 1700, end: 2599, length: 900 });
  assert.equal(parsed.segments[1].gap, true);
  assert.equal(parsed.segments[1].discontinuity, true);
  assert.equal(parsed.duration, 10);
  assert.deepEqual(parsed.encryptionMethods, ['AES-128']);
});

test('parseMediaPlaylist：METHOD=NONE 清除密钥，ENDLIST 被识别', () => {
  const text = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=AES-128,URI="k"',
    '#EXTINF:2,', 'a.ts',
    '#EXT-X-KEY:METHOD=NONE',
    '#EXTINF:2,', 'b.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const parsed = parseMediaPlaylist(text, 'https://x.test/p/m.m3u8');
  assert.equal(parsed.endList, true);
  assert.equal(parsed.segments[0].key.method, 'AES-128');
  assert.equal(parsed.segments[1].key, null);
  assert.deepEqual(parsed.encryptionMethods, ['AES-128']);
});

test('拒绝缺少 EXTINF 的伪 URI 与非 M3U8 内容', () => {
  assert.throws(() => parseMediaPlaylist('#EXTM3U\nhttps://x.test/a.ts\n', 'https://x.test/'), (error) => {
    assert.ok(error instanceof HlsError);
    assert.equal(error.code, 'INVALID_PLAYLIST');
    return true;
  });
  assert.throws(() => parseMediaPlaylist('<html>not playlist</html>', 'https://x.test/'), /不是有效的 M3U8/);
});

// ---------------------------------------------------------------------------
// probeHls
// ---------------------------------------------------------------------------

function mockFetch(routes) {
  const calls = [];
  const impl = async (url, init = {}) => {
    calls.push({ url, headers: init.headers || {} });
    const handler = routes[url];
    if (!handler) return response('not found', { status: 404, url });
    const result = typeof handler === 'function' ? await handler(init) : handler;
    if (result instanceof Response) return result;
    return response(result.body ?? result, { status: result.status ?? 200, url: result.url ?? url, headers: result.headers || {} });
  };
  impl.calls = calls;
  return impl;
}

const MASTER_URL = 'https://cdn.test/hls/master.m3u8';
const V1080 = 'https://cdn.test/hls/1080.m3u8';
const V720 = 'https://cdn.test/hls/720.m3u8';
const VAUDIO = 'https://cdn.test/hls/audio-video.m3u8';

test('probeHls(master)：排序、推荐、加密标记与不可用原因', async () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="独立音轨",DEFAULT=YES,URI="audio.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=4200000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",FRAME-RATE=25',
    '1080.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2200000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2"',
    '720.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=3840x2160,CODECS="hvc1.1.6.L120.90,mp4a.40.2",AUDIO="aud"',
    'audio-video.m3u8',
  ].join('\n');
  const routes = {
    [MASTER_URL]: master,
    [V1080]: '#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXT-X-ENDLIST\n#EXTINF:4,\na.ts\n#EXTINF:4,\nb.ts\n',
    [V720]: '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\na.ts\n#EXTINF:4,\nb.ts\n', // 无 ENDLIST 的直播流
    [VAUDIO]: '#EXTM3U\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST\n',
  };
  const fetchImpl = mockFetch(routes);
  const result = await probeHls(MASTER_URL, { fetchImpl });

  assert.equal(result.isMaster, true);
  // 支持项在前；推荐为支持项里画质最高的 1080p。
  assert.equal(result.variants.length, 3);
  const supported = result.variants.filter((v) => v.supported);
  const unsupported = result.variants.filter((v) => !v.supported);
  assert.equal(supported.length, 1);
  assert.equal(unsupported.length, 2);
  assert.equal(result.variants[0].url, V1080);
  assert.equal(result.variants[0].label, '1080p');
  assert.equal(result.variants[0].recommended, true);
  assert.equal(result.variants[0].duration, 8);
  assert.equal(result.variants[0].segmentCount, 2);
  assert.equal(result.variants[0].encrypted, false);
  assert.equal(result.variants[0].container, 'auto');

  const live = result.variants.find((v) => v.url === V720);
  assert.equal(live.live, true);
  assert.equal(live.supported, false);
  assert.match(live.reason, /直播流/);

  const separateAudio = result.variants.find((v) => v.url === VAUDIO);
  assert.equal(separateAudio.supported, false);
  assert.match(separateAudio.reason, /独立音频轨/);
  // 独立音频轨无需读取其子列表
  assert.equal(fetchImpl.calls.some((c) => c.url === VAUDIO), false);
});

test('probeHls(media)：单清晰度、AES-128、SAMPLE-AES 限制与空白列表', async () => {
  const single = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:6,\nseg0.ts\n#EXT-X-ENDLIST\n';
  const result = await probeHls('https://cdn.test/single/index.m3u8', {
    fetchImpl: mockFetch({ 'https://cdn.test/single/index.m3u8': single }),
  });
  assert.equal(result.isMaster, false);
  assert.equal(result.variants.length, 1);
  assert.equal(result.variants[0].label, '原始清晰度');
  assert.equal(result.variants[0].supported, true);
  assert.equal(result.variants[0].encrypted, true);
  assert.equal(result.variants[0].encryption, 'AES-128');
  assert.equal(result.variants[0].duration, 6);
  assert.equal(result.variants[0].recommended, undefined);

  const sampleAes = '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x"\n#EXTINF:6,\nseg0.ts\n#EXT-X-ENDLIST\n';
  const result2 = await probeHls('https://cdn.test/drm/index.m3u8', {
    fetchImpl: mockFetch({ 'https://cdn.test/drm/index.m3u8': sampleAes }),
  });
  assert.equal(result2.variants[0].supported, false);
  assert.match(result2.variants[0].reason, /不支持该加密方式/);

  const empty = '#EXTM3U\n#EXT-X-ENDLIST\n';
  const result3 = await probeHls('https://cdn.test/empty/index.m3u8', {
    fetchImpl: mockFetch({ 'https://cdn.test/empty/index.m3u8': empty }),
  });
  assert.equal(result3.variants[0].supported, false);
  assert.match(result3.variants[0].reason, /没有可下载的分片/);
});

test('probeHls：HTTP 错误与非法地址给出明确异常', async () => {
  await assert.rejects(
    () => probeHls('https://cdn.test/missing.m3u8', { fetchImpl: mockFetch({}) }),
    (error) => error instanceof HlsError && error.code === 'HTTP_ERROR' && /HTTP 404/.test(error.message),
  );
  await assert.rejects(() => probeHls('blob:https://x.test/id'), (error) => error.code === 'INVALID_URL');
});

// ---------------------------------------------------------------------------
// downloadHls：基础合并
// ---------------------------------------------------------------------------

test('downloadHls：TS 分片原样合并并回报进度（无转封装器时回退 .ts）', async () => {
  const a = fakeTs(10);
  const b = fakeTs(80);
  const playlist = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\na.ts\n#EXTINF:4,\nb.ts\n#EXT-X-ENDLIST\n';
  const fetchImpl = mockFetch({
    'https://cdn.test/ts/index.m3u8': playlist,
    'https://cdn.test/ts/a.ts': a,
    'https://cdn.test/ts/b.ts': b,
  });
  const events = [];
  const result = await downloadHls({
    url: 'https://cdn.test/ts/index.m3u8',
    fetchImpl,
    onProgress: (p) => events.push(p),
  });
  assert.equal(result.extension, 'ts');
  assert.equal(result.mime, 'video/mp2t');
  assert.equal(result.container, 'ts');
  assert.equal(result.remuxFallback, true);
  assert.equal(result.size, a.length + b.length);
  bytesEqual(new Uint8Array(await result.blob.arrayBuffer()), concat(a, b));
  assert.ok(events.some((e) => e.stage === 'downloading' && e.completedSegments === 1 && e.totalSegments === 2));
  assert.equal(events.at(-1).stage, 'done');
  assert.equal(events.at(-1).percent, 100);
  // 请求带 credentials，便于带登录态
  assert.ok(fetchImpl.calls.every((c) => c.url.startsWith('https://cdn.test/ts/')));
});

test('downloadHls：TS 通过 transmux 转封装为 MP4；失败时回退 TS', async () => {
  const a = fakeTs(1);
  const b = fakeTs(2);
  const playlist = '#EXTM3U\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST\n';
  const routes = {
    'https://cdn.test/one/index.m3u8': playlist,
    'https://cdn.test/one/a.ts': a,
  };
  const events = [];
  const mp4 = await downloadHls({
    url: 'https://cdn.test/one/index.m3u8',
    fetchImpl: mockFetch(routes),
    transmux: async (chunks) => {
      assert.equal(chunks.length, 1);
      return [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])];
    },
    onProgress: (p) => events.push(p),
  });
  assert.equal(mp4.extension, 'mp4');
  assert.equal(mp4.mime, 'video/mp4');
  assert.equal(mp4.container, 'fmp4');
  assert.equal(mp4.transmuxed, true);
  assert.equal(mp4.remuxFallback, false);
  bytesEqual(new Uint8Array(await mp4.blob.arrayBuffer()), new Uint8Array([1, 2, 3, 4, 5]));
  assert.ok(events.some((e) => e.stage === 'processing'));

  const fallback = await downloadHls({
    url: 'https://cdn.test/one/index.m3u8',
    fetchImpl: mockFetch(routes),
    transmux: async () => { throw new Error('mux.js 不支持该编码'); },
  });
  assert.equal(fallback.extension, 'ts');
  assert.equal(fallback.remuxFallback, true);
  assert.match(fallback.remuxError, /不支持该编码/);
  bytesEqual(new Uint8Array(await fallback.blob.arrayBuffer()), a);
});

test('downloadHls：fMP4 按 初始化段 + 媒体分片 顺序合并', async () => {
  const init = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]);
  const s1 = new Uint8Array([1, 1, 1]);
  const s2 = new Uint8Array([2, 2, 2]);
  const playlist = [
    '#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:4',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXTINF:4,', 'seg1.m4s',
    '#EXTINF:4,', 'seg2.m4s',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const result = await downloadHls({
    url: 'https://cdn.test/fmp4/index.m3u8',
    fetchImpl: mockFetch({
      'https://cdn.test/fmp4/index.m3u8': playlist,
      'https://cdn.test/fmp4/init.mp4': init,
      'https://cdn.test/fmp4/seg1.m4s': s1,
      'https://cdn.test/fmp4/seg2.m4s': s2,
    }),
    transmux: async () => { throw new Error('fMP4 不应调用 TS 转封装'); },
  });
  assert.equal(result.extension, 'mp4');
  assert.equal(result.mime, 'video/mp4');
  assert.equal(result.container, 'fmp4');
  assert.equal(result.transmuxed, false);
  bytesEqual(new Uint8Array(await result.blob.arrayBuffer()), concat(init, s1, s2));
});

test('downloadHls：fMP4 只有单个初始化段时也不会重复写入 init', async () => {
  const init = new Uint8Array([9, 8, 7]);
  const s1 = new Uint8Array([1]);
  const playlist = '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:4,\ns1.m4s\n#EXT-X-ENDLIST\n';
  const result = await downloadHls({
    url: 'https://cdn.test/f/index.m3u8',
    fetchImpl: mockFetch({
      'https://cdn.test/f/index.m3u8': playlist,
      'https://cdn.test/f/init.mp4': init,
      'https://cdn.test/f/s1.m4s': s1,
    }),
  });
  bytesEqual(new Uint8Array(await result.blob.arrayBuffer()), concat(init, s1));
});

test('downloadHls：缺少 EXT-X-MAP 的 fMP4 分片给出明确错误', async () => {
  const playlist = '#EXTM3U\n#EXTINF:4,\nseg1.m4s\n#EXT-X-ENDLIST\n';
  await assert.rejects(
    () => downloadHls({
      url: 'https://cdn.test/bad/index.m3u8',
      fetchImpl: mockFetch({
        'https://cdn.test/bad/index.m3u8': playlist,
        'https://cdn.test/bad/seg1.m4s': new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
      }),
    }),
    (error) => error instanceof HlsError && error.code === 'MISSING_INIT_SEGMENT',
  );
});

// ---------------------------------------------------------------------------
// AES-128 / BYTERANGE / LIVE / DRM / 取消
// ---------------------------------------------------------------------------

test('downloadHls：AES-128 使用显式 IV 解密 TS 分片', async () => {
  const key = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
  const iv = Uint8Array.from({ length: 16 }, (_, i) => (i === 15 ? 0x0a : 0));
  const plainA = fakeTs(21);
  const plainB = fakeTs(64);
  const encA = encryptAes128(plainA, key, iv);
  const encB = encryptAes128(plainB, key, iv);
  const playlist = [
    '#EXTM3U', '#EXT-X-KEY:METHOD=AES-128,URI="keys/k.bin",IV=0x0000000000000000000000000000000A',
    '#EXTINF:4,', 'a.ts', '#EXTINF:4,', 'b.ts', '#EXT-X-ENDLIST',
  ].join('\n');
  const fetchImpl = mockFetch({
    'https://cdn.test/aes/index.m3u8': playlist,
    'https://cdn.test/aes/keys/k.bin': key,
    'https://cdn.test/aes/a.ts': encA,
    'https://cdn.test/aes/b.ts': encB,
  });
  const result = await downloadHls({ url: 'https://cdn.test/aes/index.m3u8', fetchImpl });
  assert.equal(result.extension, 'ts');
  bytesEqual(new Uint8Array(await result.blob.arrayBuffer()), concat(plainA, plainB));
  // 密钥只拉取一次
  assert.equal(fetchImpl.calls.filter((c) => c.url === 'https://cdn.test/aes/keys/k.bin').length, 1);
});

test('downloadHls：未给出 IV 时按媒体序列号构造 IV', async () => {
  const key = Uint8Array.from({ length: 16 }, (_, i) => 0xa0 + i);
  const seq = 77;
  const expectedIv = new Uint8Array(16);
  new DataView(expectedIv.buffer).setBigUint64(8, BigInt(seq));
  const plain = fakeTs(33);
  const encrypted = encryptAes128(plain, key, expectedIv);
  const playlist = [
    '#EXTM3U', '#EXT-X-MEDIA-SEQUENCE:77', '#EXT-X-KEY:METHOD=AES-128,URI="k.bin"',
    '#EXTINF:4,', 'a.ts', '#EXT-X-ENDLIST',
  ].join('\n');
  const result = await downloadHls({
    url: 'https://cdn.test/seq/index.m3u8',
    fetchImpl: mockFetch({
      'https://cdn.test/seq/index.m3u8': playlist,
      'https://cdn.test/seq/k.bin': key,
      'https://cdn.test/seq/a.ts': encrypted,
    }),
  });
  bytesEqual(new Uint8Array(await result.blob.arrayBuffer()), plain);
});

test('downloadHls：fMP4 + AES-128（init 在 KEY 之前，保持明文）', async () => {
  const key = Uint8Array.from({ length: 16 }, (_, i) => 0x30 + i);
  const iv = Uint8Array.from({ length: 16 }, (_, i) => i);
  const init = new Uint8Array([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70]);
  const plain = new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9, 9]);
  const encrypted = encryptAes128(plain, key, iv);
  const playlist = [
    '#EXTM3U', '#EXT-X-MAP:URI="init.mp4"',
    '#EXT-X-KEY:METHOD=AES-128,URI="k.bin",IV=0x000102030405060708090a0b0c0d0e0f',
    '#EXTINF:4,', 'seg.m4s', '#EXT-X-ENDLIST',
  ].join('\n');
  const result = await downloadHls({
    url: 'https://cdn.test/mp4aes/index.m3u8',
    fetchImpl: mockFetch({
      'https://cdn.test/mp4aes/index.m3u8': playlist,
      'https://cdn.test/mp4aes/k.bin': key,
      'https://cdn.test/mp4aes/init.mp4': init,
      'https://cdn.test/mp4aes/seg.m4s': encrypted,
    }),
  });
  assert.equal(result.extension, 'mp4');
  bytesEqual(new Uint8Array(await result.blob.arrayBuffer()), concat(init, plain));
});

test('downloadHls：BYTERANGE 支持 206 区间响应与忽略 Range 的 200 响应', async () => {
  const segA = fakeTs(3, 3);
  const segB = fakeTs(99, 3);
  const whole = concat(segA, segB);
  const lengthA = segA.length;
  const lengthB = segB.length;
  const playlist = [
    '#EXTM3U', '#EXTINF:4,', `#EXT-X-BYTERANGE:${lengthA}@0`, 'all.ts',
    '#EXTINF:4,', `#EXT-X-BYTERANGE:${lengthB}@${lengthA}`, 'all.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const rangeCalls = [];
  const fetchImpl = async (url, init = {}) => {
    rangeCalls.push({ url, range: init.headers?.Range || init.headers?.range || '' });
    if (url === 'https://cdn.test/range/index.m3u8') return response(playlist, { url });
    if (url === 'https://cdn.test/range/all.ts') {
      const match = String(init.headers?.Range || '').match(/^bytes=(\d+)-(\d+)$/);
      if (!match) return response(whole, { url });
      const start = Number(match[1]);
      const end = Number(match[2]);
      return response(whole.slice(start, end + 1), { status: 206, url, headers: { 'content-range': `bytes ${start}-${end}/${whole.length}` } });
    }
    return response('no', { status: 404, url });
  };
  const result = await downloadHls({
    url: 'https://cdn.test/range/index.m3u8',
    fetchImpl,
    transmux: async (chunks) => {
      assert.equal(chunks[0].length, lengthA);
      assert.equal(chunks[1].length, lengthB);
      return chunks;
    },
  });
  bytesEqual(new Uint8Array(await result.blob.arrayBuffer()), whole);
  assert.ok(rangeCalls.some((c) => c.url.endsWith('all.ts') && c.range === `bytes=0-${lengthA - 1}`));
  assert.ok(rangeCalls.some((c) => c.range === `bytes=${lengthA}-${whole.length - 1}`));

  // 服务器忽略 Range，返回 200 整文件：下载器应自行截取
  let ignoredRangeFileRequests = 0;
  const fetchIgnoringRange = async (url, init = {}) => {
    if (url.endsWith('index.m3u8')) return response(playlist, { url });
    if (url.endsWith('all.ts')) ignoredRangeFileRequests += 1;
    return response(whole, { status: 200, url, headers: { 'content-length': String(whole.length) } });
  };
  const result2 = await downloadHls({
    url: 'https://cdn.test/range/index.m3u8',
    fetchImpl: fetchIgnoringRange,
    transmux: async (chunks) => chunks,
  });
  bytesEqual(new Uint8Array(await result2.blob.arrayBuffer()), whole);
  assert.equal(ignoredRangeFileRequests, 1, '忽略 Range 的服务器只需下载一次整文件，后续分片应从缓存切片');
});

test('downloadHls：直播流、DRM 与不支持的加密方式被拒绝', async () => {
  const live = '#EXTM3U\n#EXTINF:4,\na.ts\n';
  await assert.rejects(() => downloadHls({
    url: 'https://cdn.test/live/index.m3u8',
    fetchImpl: mockFetch({ 'https://cdn.test/live/index.m3u8': live }),
  }), (error) => error.code === 'LIVE_NOT_SUPPORTED');

  const drm = '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x"\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST\n';
  await assert.rejects(() => downloadHls({
    url: 'https://cdn.test/drm/index.m3u8',
    fetchImpl: mockFetch({ 'https://cdn.test/drm/index.m3u8': drm }),
  }), (error) => error.code === 'UNSUPPORTED_ENCRYPTION');

  const widevine = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://x/key",KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST\n';
  await assert.rejects(() => downloadHls({
    url: 'https://cdn.test/wv/index.m3u8',
    fetchImpl: mockFetch({ 'https://cdn.test/wv/index.m3u8': widevine }),
  }), (error) => error.code === 'UNSUPPORTED_DRM');
});

test('downloadHls：AES 解密失败、HTTP 错误与缺少密钥时信息清晰', async () => {
  const key = new Uint8Array(16).fill(1);
  const garbage = new Uint8Array(64).fill(7);
  const playlist = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k.bin",IV=0x00000000000000000000000000000001\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST\n';
  await assert.rejects(() => downloadHls({
    url: 'https://cdn.test/x/index.m3u8',
    fetchImpl: mockFetch({
      'https://cdn.test/x/index.m3u8': playlist,
      'https://cdn.test/x/k.bin': key,
      'https://cdn.test/x/a.ts': garbage,
    }),
  }), (error) => error.code === 'DECRYPT_ERROR' && /AES-128 解密失败/.test(error.message));

  await assert.rejects(() => downloadHls({
    url: 'https://cdn.test/x/index.m3u8',
    fetchImpl: mockFetch({
      'https://cdn.test/x/index.m3u8': playlist,
      'https://cdn.test/x/k.bin': new Uint8Array(8),
      'https://cdn.test/x/a.ts': garbage,
    }),
  }), (error) => error.code === 'INVALID_KEY');

  const badSeg = '#EXTM3U\n#EXTINF:4,\nmissing.ts\n#EXT-X-ENDLIST\n';
  await assert.rejects(() => downloadHls({
    url: 'https://cdn.test/y/index.m3u8',
    fetchImpl: mockFetch({ 'https://cdn.test/y/index.m3u8': badSeg }),
  }), (error) => error.code === 'HTTP_ERROR' && /第 1\/1 个分片/.test(error.message));
});

test('downloadHls：已取消的 signal 以 AbortError 结束', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => downloadHls({
    url: 'https://cdn.test/abort/index.m3u8',
    signal: controller.signal,
    fetchImpl: mockFetch({}),
  }), (error) => error.name === 'AbortError');
});

test('downloadHls：传入 master 地址时自动选择最高画质的可下载项', async () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080', '1080.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720', '720.m3u8',
  ].join('\n');
  const plain = fakeTs(5);
  const fetchImpl = mockFetch({
    'https://cdn.test/m/master.m3u8': master,
    'https://cdn.test/m/1080.m3u8': '#EXTM3U\n#EXTINF:4,\n1080.ts\n#EXT-X-ENDLIST\n',
    'https://cdn.test/m/720.m3u8': '#EXTM3U\n#EXTINF:4,\n720.ts\n#EXT-X-ENDLIST\n',
    'https://cdn.test/m/1080.ts': plain,
    'https://cdn.test/m/720.ts': new Uint8Array([7, 7, 7]),
  });
  const result = await downloadHls({ url: 'https://cdn.test/m/master.m3u8', fetchImpl });
  bytesEqual(new Uint8Array(await result.blob.arrayBuffer()), plain);
});

// ---------------------------------------------------------------------------
// 审阅补充的边界用例（Packed Audio / muxed AUDIO 组 / 缺 MAP / 非 http URI）
// ---------------------------------------------------------------------------

function fakeId3(payloadLength = 16) {
  const tag = new Uint8Array(10 + payloadLength);
  tag.set([0x49, 0x44, 0x33, 0x04, 0x00, 0x00], 0); // "ID3" v2.4，无 flags
  tag[6] = (payloadLength >> 21) & 0x7f;
  tag[7] = (payloadLength >> 14) & 0x7f;
  tag[8] = (payloadLength >> 7) & 0x7f;
  tag[9] = payloadLength & 0x7f;
  for (let i = 0; i < payloadLength; i += 1) tag[10 + i] = 0x50; // PRIV 标识字节（与时间戳解析无关）
  return tag;
}

function fakeAdts(payload) {
  // 7 字节 ADTS 头 + 负载；仅用于验证魔数识别与 ID3 剥离，不需要真实音频帧。
  return concat(new Uint8Array([0xff, 0xf1, 0x50, 0x80, 0x02, 0x1f, 0xfc]), payload);
}

test('probeHls：AUDIO 组没有带 URI 的 rendition 时按混流处理，不误判为独立音频轨', async () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="mux",NAME="主音轨",DEFAULT=YES',
    '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",AUDIO="mux"',
    'video.m3u8',
  ].join('\n');
  const media = '#EXTM3U\n#EXTINF:4,\nvideo.ts\n#EXT-X-ENDLIST\n';
  const ts = fakeTs(44);
  const fetchImpl = mockFetch({
    'https://cdn.test/mux/master.m3u8': master,
    'https://cdn.test/mux/video.m3u8': media,
    'https://cdn.test/mux/video.ts': ts,
  });
  const probe = await probeHls('https://cdn.test/mux/master.m3u8', { fetchImpl });
  assert.equal(probe.variants.length, 1);
  assert.equal(probe.variants[0].supported, true);
  assert.equal(probe.variants[0].recommended, true);
  assert.equal(probe.variants[0].reason, '');
  const result = await downloadHls({ url: 'https://cdn.test/mux/master.m3u8', fetchImpl });
  bytesEqual(new Uint8Array(await result.blob.arrayBuffer()), ts);
});

test('probeHls / downloadHls：缺少 EXT-X-MAP 的 fMP4 在探测阶段就标为不可下载', async () => {
  const playlist = '#EXTM3U\n#EXTINF:4,\nseg1.m4s\n#EXTINF:4,\nseg2.m4s\n#EXT-X-ENDLIST\n';
  const fetchImpl = mockFetch({
    'https://cdn.test/nomap/index.m3u8': playlist,
    'https://cdn.test/nomap/seg1.m4s': new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
  });
  const probe = await probeHls('https://cdn.test/nomap/index.m3u8', { fetchImpl });
  assert.equal(probe.variants[0].supported, false);
  assert.equal(probe.variants[0].container, 'missing-map');
  assert.match(probe.variants[0].reason, /EXT-X-MAP/);
  assert.equal(fetchImpl.calls.some((c) => c.url.endsWith('seg1.m4s')), false, '探测阶段不应读取媒体分片');
  await assert.rejects(
    () => downloadHls({ url: 'https://cdn.test/nomap/index.m3u8', fetchImpl }),
    (error) => error.code === 'MISSING_INIT_SEGMENT',
  );
});

test('Packed Audio：带 ID3v2 前缀的 ADTS 分片可识别，输出 .aac 时剥离 ID3', async () => {
  const frameA = fakeAdts(new Uint8Array([1, 2, 3, 4, 5]));
  const frameB = fakeAdts(new Uint8Array([6, 7, 8, 9, 10, 11]));
  const segA = concat(fakeId3(24), frameA);
  const segB = concat(fakeId3(60), frameB);
  assert.equal(looksLikeAdts(frameA), true);
  assert.equal(looksLikeAdts(segA), false, '带 ID3 前缀时原始魔数不在字节 0');
  bytesEqual(stripLeadingId3(segA), frameA);
  bytesEqual(stripLeadingId3(frameB), frameB);

  const playlist = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\na.aac\n#EXTINF:2,\nb.aac\n#EXT-X-ENDLIST\n';
  const fetchImpl = mockFetch({
    'https://cdn.test/packed/index.m3u8': playlist,
    'https://cdn.test/packed/a.aac': segA,
    'https://cdn.test/packed/b.aac': segB,
  });
  const probe = await probeHls('https://cdn.test/packed/index.m3u8', { fetchImpl });
  assert.equal(probe.variants[0].supported, true);
  assert.equal(probe.variants[0].encrypted, false);
  const result = await downloadHls({ url: 'https://cdn.test/packed/index.m3u8', fetchImpl });
  assert.equal(result.extension, 'aac');
  assert.equal(result.mime, 'audio/aac');
  assert.equal(result.container, 'adts');
  assert.equal(result.transmuxed, false);
  bytesEqual(new Uint8Array(await result.blob.arrayBuffer()), concat(frameA, frameB));
});

test('probeHls：暂不支持的 Packed Audio 扩展名在探测阶段明确拒绝', async () => {
  const playlist = '#EXTM3U\n#EXTINF:2,\na.mp3\n#EXT-X-ENDLIST\n';
  const probe = await probeHls('https://cdn.test/mp3/index.m3u8', {
    fetchImpl: mockFetch({ 'https://cdn.test/mp3/index.m3u8': playlist }),
  });
  assert.equal(probe.variants[0].supported, false);
  assert.match(probe.variants[0].reason, /Packed Audio/);
});

test('downloadHls / probeHls：播放列表中的 data:、file: 等非 http(s) URI 被拒绝', async () => {
  const badMedia = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=AES-128,URI="file:///etc/passwd"',
    '#EXTINF:4,',
    'data:video/mp2t;base64,AAAA',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url === 'https://cdn.test/safe/index.m3u8') return response(badMedia, { url });
    throw new Error(`不应请求：${url}`);
  };
  await assert.rejects(
    () => downloadHls({ url: 'https://cdn.test/safe/index.m3u8', fetchImpl }),
    (error) => error instanceof HlsError && error.code === 'UNSUPPORTED_URI',
  );
  assert.deepEqual(calls, ['https://cdn.test/safe/index.m3u8'], '只允许请求 http/https 资源');

  const masterWithDataVariant = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720',
    'data:application/vnd.apple.mpegurl;base64,I0VYVE0zVQ==',
  ].join('\n');
  const probeCalls = [];
  const probe = await probeHls('https://cdn.test/safe/master.m3u8', {
    fetchImpl: async (url) => {
      probeCalls.push(url);
      return response(masterWithDataVariant, { url });
    },
  });
  assert.equal(probe.variants[0].supported, false);
  assert.match(probe.variants[0].reason, /仅允许 http\/https/);
  assert.deepEqual(probeCalls, ['https://cdn.test/safe/master.m3u8']);
});

test('probeHls：前 16 个高画质变体全不可用时，继续探测后面的可下载变体', async () => {
  const lines = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="独立音轨",DEFAULT=YES,URI="audio.m3u8"',
  ];
  for (let i = 0; i < 16; i += 1) {
    lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${5000000 - i * 1000},RESOLUTION=1920x1080,AUDIO="aud"`, `drm-${i}.m3u8`);
  }
  lines.push('#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720', 'plain-720.m3u8');
  const routes = {
    'https://cdn.test/many/master.m3u8': lines.join('\n'),
    'https://cdn.test/many/plain-720.m3u8': '#EXTM3U\n#EXTINF:4,\nplain.ts\n#EXT-X-ENDLIST\n',
    'https://cdn.test/many/plain.ts': fakeTs(9),
  };
  const fetchImpl = mockFetch(routes);
  const probe = await probeHls('https://cdn.test/many/master.m3u8', { fetchImpl });
  const supported = probe.variants.filter((v) => v.supported);
  assert.equal(supported.length, 1);
  assert.equal(supported[0].label, '720p');
  assert.equal(supported[0].recommended, true);
  assert.equal(probe.variants.length, 17, '第一批 16 个全不可用时才继续探测下一批');
  assert.equal(fetchImpl.calls.some((c) => c.url.endsWith('plain-720.m3u8')), true);
  assert.equal(fetchImpl.calls.some((c) => c.url.endsWith('drm-0.m3u8')), false);
});

// ---------------------------------------------------------------------------
// Debug 模式：inspectHlsSource / inspectHlsVariant
// ---------------------------------------------------------------------------

test('inspectHlsSource(media)：列出 TS 的绝对地址、时长、加密、字节区间、GAP 与初始化段', async () => {
  const playlist = [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:4',
    '#EXT-X-MEDIA-SEQUENCE:42',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXT-X-MAP:URI="init.mp4",BYTERANGE="700@0"',
    '#EXT-X-KEY:METHOD=AES-128,URI="../keys/k.bin",IV=0x0000000000000000000000000000000A',
    '#EXTINF:4.0,',
    'seg-000.ts',
    '#EXTINF:2.5,',
    '#EXT-X-BYTERANGE:1000@700',
    'media.ts',
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-GAP',
    '#EXTINF:4,',
    'gap.ts',
    '#EXTINF:4,',
    'last.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const fetchImpl = mockFetch({ 'https://cdn.test/debug/index.m3u8': playlist });
  const result = await inspectHlsSource('https://cdn.test/debug/index.m3u8', { fetchImpl });
  assert.equal(result.isMaster, false);
  assert.deepEqual(result.variants, []);
  assert.equal(result.selectedVariantUrl, 'https://cdn.test/debug/index.m3u8');
  const p = result.playlist;
  assert.equal(p.url, 'https://cdn.test/debug/index.m3u8');
  assert.equal(p.mediaSequence, 42);
  assert.equal(p.playlistType, 'VOD');
  assert.equal(p.segmentCount, 4);
  assert.equal(p.tsCount, 4);
  assert.equal(p.gapCount, 1);
  assert.equal(p.duration, 14.5);
  assert.equal(p.live, false);
  assert.equal(p.endList, true);
  assert.equal(p.encrypted, true);
  assert.deepEqual(p.encryptionMethods, ['AES-128']);
  assert.equal(p.hasInit, true);
  assert.equal(p.initSegments.length, 1);
  assert.deepEqual(p.initSegments[0], {
    url: 'https://cdn.test/debug/init.mp4',
    byteRange: { start: 0, end: 699, length: 700 },
    encrypted: false,
    keyMethod: '',
  });

  assert.equal(p.segments.length, 4);
  assert.deepEqual(p.segments[0], {
    index: 1,
    sequence: 42,
    url: 'https://cdn.test/debug/seg-000.ts',
    extension: 'ts',
    type: 'ts',
    typeLabel: 'TS',
    duration: 4,
    byteRange: null,
    gap: false,
    discontinuity: false,
    encrypted: true,
    keyMethod: 'AES-128',
    keyUri: 'https://cdn.test/keys/k.bin',
    hasInit: true,
  });
  assert.equal(p.segments[1].sequence, 43);
  assert.equal(p.segments[1].url, 'https://cdn.test/debug/media.ts');
  assert.equal(p.segments[1].duration, 2.5);
  assert.deepEqual(p.segments[1].byteRange, { start: 700, end: 1699, length: 1000 });
  assert.equal(p.segments[2].gap, true);
  assert.equal(p.segments[2].discontinuity, true);
  assert.equal(p.segments[3].url, 'https://cdn.test/debug/last.ts');
  // Debug 只读取清单文本，不请求任何 TS 分片或密钥
  assert.deepEqual(fetchImpl.calls.map((call) => call.url), ['https://cdn.test/debug/index.m3u8']);
});

test('inspectHlsSource(media)：识别 TS / M4S / MP4 / AAC / MP3 / 其它分片类型', async () => {
  const playlist = [
    '#EXTM3U',
    '#EXTINF:1,', 'a.ts',
    '#EXTINF:1,', 'b.m4s',
    '#EXTINF:1,', 'c.mp4',
    '#EXTINF:1,', 'd.aac',
    '#EXTINF:1,', 'e.mp3',
    '#EXTINF:1,', 'chunk?id=1',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const result = await inspectHlsSource('https://cdn.test/types/index.m3u8', {
    fetchImpl: mockFetch({ 'https://cdn.test/types/index.m3u8': playlist }),
  });
  assert.deepEqual(result.playlist.segments.map((s) => s.type), ['ts', 'm4s', 'mp4', 'aac', 'mp3', 'other']);
  assert.deepEqual(result.playlist.segments.map((s) => s.typeLabel), ['TS', 'M4S', 'MP4', 'AAC', 'MP3', '分片']);
  assert.equal(result.playlist.segments[5].url, 'https://cdn.test/types/chunk?id=1');
  assert.equal(result.playlist.tsCount, 1);
  assert.equal(result.playlist.segmentCount, 6);
});

test('inspectHlsSource(master)：返回清晰度列表，默认查看最高画质的非独立音频变体', async () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="独立音轨",DEFAULT=YES,URI="audio.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=1800000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="aud"',
    '720p/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=1100000,RESOLUTION=640x360,CODECS="avc1.4d401f,mp4a.40.2"',
    '360p/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=480000,RESOLUTION=426x240,CODECS="avc1.4d4015,mp4a.40.2"',
    '240p/index.m3u8',
  ].join('\n');
  const routes = {
    'https://cdn.test/dbg/master.m3u8': master,
    'https://cdn.test/dbg/360p/index.m3u8': '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg0.ts\n#EXTINF:4,\nseg1.ts\n#EXT-X-ENDLIST\n',
    'https://cdn.test/dbg/240p/index.m3u8': '#EXTM3U\n#EXTINF:4,\nlow0.ts\n#EXT-X-ENDLIST\n',
  };
  const fetchImpl = mockFetch(routes);
  const result = await inspectHlsSource('https://cdn.test/dbg/master.m3u8', { fetchImpl });
  assert.equal(result.isMaster, true);
  assert.equal(result.url, 'https://cdn.test/dbg/master.m3u8');
  assert.deepEqual(result.variants.map((v) => v.label), ['720p', '360p', '240p']);
  assert.equal(result.variants[0].independentAudio, true);
  assert.equal(result.variants[1].independentAudio, false);
  assert.equal(result.variants[0].url, 'https://cdn.test/dbg/720p/index.m3u8');
  assert.equal(result.variants[0].bandwidth, 1800000);
  assert.equal(result.variants[0].width, 1280);
  assert.equal(result.variants[0].height, 720);
  assert.equal(result.selectedVariantUrl, 'https://cdn.test/dbg/360p/index.m3u8');
  assert.equal(result.selectedVariantLabel, '360p');
  assert.equal(result.playlist.url, 'https://cdn.test/dbg/360p/index.m3u8');
  assert.deepEqual(result.playlist.segments.map((s) => s.url), [
    'https://cdn.test/dbg/360p/seg0.ts',
    'https://cdn.test/dbg/360p/seg1.ts',
  ]);
  // 只读取 master 与默认选中的 360p，不预读其它清晰度
  assert.deepEqual(fetchImpl.calls.map((c) => c.url), [
    'https://cdn.test/dbg/master.m3u8',
    'https://cdn.test/dbg/360p/index.m3u8',
  ]);
});

test('inspectHlsVariant：切换清晰度时读取对应 media 列表；master 地址与非法协议被拒绝', async () => {
  const fetchImpl = mockFetch({
    'https://cdn.test/dbg/240p/index.m3u8': '#EXTM3U\n#EXTINF:4,\nlow0.ts\n#EXT-X-ENDLIST\n',
    'https://cdn.test/dbg/master.m3u8': '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nlow.m3u8\n',
  });
  const low = await inspectHlsVariant('https://cdn.test/dbg/240p/index.m3u8', { fetchImpl });
  assert.equal(low.url, 'https://cdn.test/dbg/240p/index.m3u8');
  assert.equal(low.resolvedUrl, 'https://cdn.test/dbg/240p/index.m3u8');
  assert.equal(low.playlist.segmentCount, 1);
  assert.equal(low.playlist.segments[0].url, 'https://cdn.test/dbg/240p/low0.ts');
  assert.equal(low.playlist.segments[0].index, 1);

  await assert.rejects(
    () => inspectHlsVariant('https://cdn.test/dbg/master.m3u8', { fetchImpl }),
    (error) => error instanceof HlsError && error.code === 'MASTER_PLAYLIST',
  );
  await assert.rejects(() => inspectHlsSource('blob:https://cdn.test/123'), (error) => error.code === 'INVALID_URL');
  await assert.rejects(() => inspectHlsVariant('file:///tmp/list.m3u8'), (error) => error.code === 'INVALID_URL');
  await assert.rejects(
    () => inspectHlsSource('https://cdn.test/dbg/404.m3u8', { fetchImpl }),
    (error) => error.code === 'HTTP_ERROR' && /HTTP 404/.test(error.message),
  );
});

test('inspectHlsSource：没有 URI 的 AUDIO 组按混流处理，默认选中最高画质而非误判独立音频', async () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="mux",NAME="主音轨",DEFAULT=YES',
    '#EXT-X-STREAM-INF:BANDWIDTH=1800000,RESOLUTION=1280x720,AUDIO="mux"',
    '720.m3u8',
  ].join('\n');
  const fetchImpl = mockFetch({
    'https://cdn.test/mux-debug/master.m3u8': master,
    'https://cdn.test/mux-debug/720.m3u8': '#EXTM3U\n#EXTINF:4,\nseg.ts\n#EXT-X-ENDLIST\n',
  });
  const result = await inspectHlsSource('https://cdn.test/mux-debug/master.m3u8', { fetchImpl });
  assert.equal(result.variants[0].independentAudio, false);
  assert.equal(result.selectedVariantUrl, 'https://cdn.test/mux-debug/720.m3u8');
  assert.equal(result.playlist.segments[0].url, 'https://cdn.test/mux-debug/seg.ts');
});
