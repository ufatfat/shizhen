import test from 'node:test';
import assert from 'node:assert/strict';

import {
  KIND,
  MEDIA_TYPE,
  classifyDomSource,
  classifyNetworkResponse,
  classifyUrl,
  filenameFromContentDisposition,
  getUrlExtension,
  isHttpUrl,
  normalizeMime,
} from '../../lib/media.js';
import {
  buildDirectFilename,
  buildHlsFilenameBase,
  formatBitrate,
  formatBytes,
  formatDuration,
  formatEta,
  formatSpeed,
  sanitizeFilename,
} from '../../lib/utils.js';

test('classifyUrl 识别 HLS / DASH / 视频 / 音频扩展名', () => {
  assert.deepEqual(classifyUrl('https://v.test/a/master.m3u8?token=1'), { kind: KIND.HLS, mediaType: MEDIA_TYPE.STREAM });
  assert.deepEqual(classifyUrl('https://v.test/live.mpd'), { kind: KIND.DASH, mediaType: MEDIA_TYPE.STREAM });
  assert.deepEqual(classifyUrl('https://v.test/movie.MP4?x=1'), { kind: KIND.DIRECT, mediaType: MEDIA_TYPE.VIDEO });
  assert.deepEqual(classifyUrl('https://v.test/song.flac'), { kind: KIND.DIRECT, mediaType: MEDIA_TYPE.AUDIO });
  assert.equal(classifyUrl('https://v.test/page.html'), null);
  assert.equal(classifyUrl('not a url'), null);
});

test('classifyNetworkResponse：Content-Type 可识别无扩展名地址，忽略错误页', () => {
  assert.deepEqual(
    classifyNetworkResponse({ url: 'https://cdn.test/videoplayback?id=1', mime: 'video/mp4; codecs="avc1"', requestType: 'media' }),
    { kind: KIND.DIRECT, mediaType: MEDIA_TYPE.VIDEO, extension: 'mp4' },
  );
  assert.deepEqual(
    classifyNetworkResponse({ url: 'https://cdn.test/stream', mime: 'application/vnd.apple.mpegurl', requestType: 'xmlhttprequest' }),
    { kind: KIND.HLS, mediaType: MEDIA_TYPE.STREAM, extension: 'm3u8' },
  );
  assert.deepEqual(
    classifyNetworkResponse({ url: 'https://cdn.test/manifest', mime: 'application/dash+xml', requestType: 'xmlhttprequest' }),
    { kind: KIND.DASH, mediaType: MEDIA_TYPE.STREAM, extension: 'mpd' },
  );
  // 像视频扩展名但返回 HTML 的错误页不应收录
  assert.equal(classifyNetworkResponse({ url: 'https://cdn.test/movie.mp4', mime: 'text/html; charset=utf-8', requestType: 'main_frame' }), null);
  // 没有扩展名也没有媒体 MIME 的 JSON / HTML 不收录
  assert.equal(classifyNetworkResponse({ url: 'https://cdn.test/api/data', mime: 'application/json', requestType: 'xmlhttprequest' }), null);
  // 无扩展名的 octet-stream 也不臆测
  assert.equal(classifyNetworkResponse({ url: 'https://cdn.test/download?id=5', mime: 'application/octet-stream', requestType: 'xmlhttprequest' }), null);
});

test('classifyNetworkResponse：抑制 XHR 拉取的 HLS 分片，保留 <video> 直链 .ts', () => {
  assert.equal(
    classifyNetworkResponse({ url: 'https://cdn.test/hls/seg-1.ts', mime: 'video/mp2t', requestType: 'xmlhttprequest' }),
    null,
  );
  assert.equal(
    classifyNetworkResponse({ url: 'https://cdn.test/hls/seg-1.m4s', mime: 'video/iso.segment', requestType: 'xmlhttprequest' }),
    null,
  );
  assert.deepEqual(
    classifyNetworkResponse({ url: 'https://cdn.test/archive/full.ts', mime: 'video/mp2t', requestType: 'media' }),
    { kind: KIND.DIRECT, mediaType: MEDIA_TYPE.VIDEO, extension: 'ts' },
  );
  // 普通 mp4 即便来自 XHR 也保留（有些站点用 fetch 取完整视频）
  assert.deepEqual(
    classifyNetworkResponse({ url: 'https://cdn.test/movie.mp4', mime: 'application/octet-stream', requestType: 'xmlhttprequest' }),
    { kind: KIND.DIRECT, mediaType: MEDIA_TYPE.VIDEO, extension: 'mp4' },
  );
});

test('classifyNetworkResponse：无扩展名的 XHR/fetch 分段 MIME 不再被当成直链', () => {
  // HLS/DASH 播放器常用无扩展名 URL 拉取的分段类型；仅凭 MIME 不得收录为可下载直链。
  for (const mime of ['video/mp2t', 'video/iso.segment', 'video/mp4', 'audio/mp4', 'audio/aac', 'audio/mpeg']) {
    assert.equal(
      classifyNetworkResponse({ url: `https://cdn.test/chunk?id=123&mime=${encodeURIComponent(mime)}`, mime, requestType: 'xmlhttprequest' }),
      null,
      `XHR 无扩展名 ${mime} 不应成为直链`,
    );
  }
  // <video>/<audio> 发起的请求仍然可以凭 MIME 识别无扩展名直链
  assert.deepEqual(
    classifyNetworkResponse({ url: 'https://cdn.test/stream?id=123', mime: 'video/mp4', requestType: 'media' }),
    { kind: KIND.DIRECT, mediaType: MEDIA_TYPE.VIDEO, extension: 'mp4' },
  );
  assert.deepEqual(
    classifyNetworkResponse({ url: 'https://cdn.test/stream?id=123', mime: 'audio/mpeg', requestType: 'media' }),
    { kind: KIND.DIRECT, mediaType: MEDIA_TYPE.AUDIO, extension: 'mp3' },
  );
  // 未被分段过滤的普通文件扩展名（.mp4）来自 XHR 时仍可作为完整直链收录
  assert.deepEqual(
    classifyNetworkResponse({ url: 'https://cdn.test/full-video.mp4?token=x', mime: 'video/mp4', requestType: 'xmlhttprequest' }),
    { kind: KIND.DIRECT, mediaType: MEDIA_TYPE.VIDEO, extension: 'mp4' },
  );
});

test('classifyDomSource 处理 blob 与非标准地址', () => {
  assert.deepEqual(classifyDomSource('blob:https://site.test/abc-123'), { kind: KIND.BLOB, mediaType: MEDIA_TYPE.STREAM });
  assert.deepEqual(
    classifyDomSource('https://site.test/stream?id=1', 'video/webm; codecs="vp9"'),
    { kind: KIND.DIRECT, mediaType: MEDIA_TYPE.VIDEO },
  );
  assert.equal(classifyDomSource('data:video/mp4;base64,AAAA'), null);
  assert.equal(classifyDomSource('https://site.test/stream?id=1', ''), null);
});

test('MIME、Content-Disposition 与 URL 小工具', () => {
  assert.equal(normalizeMime('Video/MP4; codecs="avc1"'), 'video/mp4');
  assert.equal(getUrlExtension('https://x.test/a/b.m3u8?foo=bar.mp4'), 'm3u8');
  assert.equal(isHttpUrl('https://x.test'), true);
  assert.equal(isHttpUrl('javascript:alert(1)'), false);
  assert.equal(filenameFromContentDisposition('attachment; filename="我的 视频.mp4"'), '我的 视频.mp4');
  assert.equal(filenameFromContentDisposition("attachment; filename*=UTF-8''%E6%8B%BE%E5%B8%A7.mp4"), '拾帧.mp4');
  assert.equal(filenameFromContentDisposition('inline'), '');
});

test('sanitizeFilename 清理非法字符、保留设备名与长度', () => {
  assert.equal(sanitizeFilename('a<b>c:d"e/f\\g|h?i*j'), 'a b c d e f g h i j');
  assert.equal(sanitizeFilename('  ..hello.  '), 'hello');
  assert.equal(sanitizeFilename('CON'), '_CON');
  assert.equal(sanitizeFilename('nul.txt'), '_nul.txt');
  assert.equal(sanitizeFilename('正常名称.mp4', { fallback: 'x' }), '正常名称.mp4');
  assert.equal(sanitizeFilename('', { fallback: '视频' }), '视频');
  assert.equal(Array.from(sanitizeFilename('长'.repeat(200), { maxLength: 20 })).length, 20);
  // 按 UTF-8 字节数截断（每个汉字 3 字节）：默认上限 190 字节，避免 Linux/macOS 的 255 字节文件名上限。
  const longChinese = sanitizeFilename('帧'.repeat(200));
  assert.ok(new TextEncoder().encode(longChinese).length <= 190);
  assert.ok(Array.from(longChinese).length >= 60);
  const tinyBytes = sanitizeFilename('视频标题'.repeat(20), { maxBytes: 12 });
  assert.ok(new TextEncoder().encode(tinyBytes).length <= 12);
  assert.ok(tinyBytes.length > 0);
});

test('buildDirectFilename 依据建议名、URL 末段与页面标题生成安全路径', () => {
  assert.equal(
    buildDirectFilename({ pageTitle: 'T', url: 'https://x.test/a.mp4', suggestedFilename: '我的视频.mp4', extension: 'mp4', folder: '拾帧' }),
    '拾帧/我的视频.mp4',
  );
  assert.equal(
    buildDirectFilename({ pageTitle: 'T', url: 'https://x.test/a/b.mov', extension: 'mov', folder: '拾帧' }),
    '拾帧/b.mov',
  );
  // index / 纯数字等无意义末段改用页面标题
  assert.equal(
    buildDirectFilename({ pageTitle: '一段<视频>标题', url: 'https://x.test/media/index.mp4', extension: 'mp4', folder: '拾帧' }),
    '拾帧/一段 视频 标题.mp4',
  );
  // 标题中的斜杠不会变成子目录
  assert.equal(
    buildDirectFilename({ pageTitle: '../../evil', url: 'https://x.test/video/12345.mp4', extension: 'mp4', folder: '拾帧' }),
    '拾帧/.. .. evil.mp4'.replace('.. .. evil', 'evil'),
  );
});

test('buildHlsFilenameBase 组合标题、画质并清理', () => {
  assert.equal(buildHlsFilenameBase({ title: '示例视频', url: 'https://x.test/1080.m3u8', quality: '1080p' }), '示例视频 1080p');
  assert.equal(buildHlsFilenameBase({ title: '示例视频', url: 'https://x.test/1080.m3u8', quality: '' }), '示例视频');
  assert.equal(buildHlsFilenameBase({ title: '', url: 'https://x.test/path/movie.m3u8', quality: '720p' }), 'movie 720p');
  assert.equal(buildHlsFilenameBase({ title: 'a/b:c*d', url: 'https://x.test/a.m3u8', quality: '1080p' }), 'a b c d 1080p');
});

test('格式化函数输出人类可读的值', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1024), '1 KB');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5 MB');
  assert.equal(formatBytes(2.5 * 1024 * 1024 * 1024), '2.5 GB');
  assert.equal(formatDuration(0), '0:00');
  assert.equal(formatDuration(65), '1:05');
  assert.equal(formatDuration(3723), '1:02:03');
  assert.equal(formatBitrate(5000000), '5 Mbps');
  assert.equal(formatBitrate(128000), '128 kbps');
  assert.equal(formatSpeed(2 * 1024 * 1024), '2 MB/s');
  assert.equal(formatEta(0.4), '即将完成');
  assert.equal(formatEta(12), '约 12 秒');
  assert.equal(formatEta(180), '约 3 分钟');
});
