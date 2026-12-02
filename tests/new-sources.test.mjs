import assert from 'node:assert/strict';
import test from 'node:test';
import { loadPlugin } from './host.mjs';

const result = (data, status = 200) => ({ status, body: JSON.stringify({ code: 0, data }) });
const html = (body, status = 200) => ({ status, body });
const fixtureSearch = '<title>Search - SeedHub</title><div class="content"><div class="cover"><a class="image" href="/movies/101/"><img></a><h2><a class="header-anchor">#</a>示例作品</h2><li>2026 / 剧集 / 中国大陆</li></div></div>';
const fixtureMagnet = 'magnet:?xt=urn:btih:0123456789012345678901234567890123456789';
const fixtureDetail = `<nav><a href="/categories/1/movies/">电影</a></nav><h1 id="cover">示例作品</h1><div class="cover-container"><div><li>首播：2026</li><a href="/categories/3/">剧集</a></div></div>
<ul class="pan-links">
<li><a data-link="pan.baidu.com" title="百度全集" href="/link_start/?redirect_to=pan_id_202&amp;movie_title=示例作品">百度</a></li>
<li><a data-link="pan.quark.cn" href="/link_start/?redirect_to=pan_id_203">夸克</a></li>
<li><a data-link="pan.baidu.com" href="https://example.invalid/link_start/?redirect_to=pan_id_204">伪造</a></li>
</ul>
<ul class="seeds"><li><a href="${fixtureMagnet}">磁力</a></li></ul>`;
const query = { keyword: '示例作品', year: 2026, media_type: 'tv' };
const plain = value => JSON.parse(JSON.stringify(value));

test('全盘只请求 115、合并重复分享并保留提取码', () => {
  const source = loadPlugin('balge.quanpan', {
    fetch(url, req) {
      assert.match(url, /^https:\/\/quanpan\.xyz\//);
      if (url.endsWith('/api/auth/token')) return result({ token: 'fixture-token', ttl_ms: 60_000 });
      assert.equal(req.method, 'POST');
      assert.equal(req.headers['X-QP-K'], 'fixture-token');
      assert.deepEqual(JSON.parse(req.body).cloud_types, ['115']);
      return result({
        merged_by_type: { '115': [{ url: 'https://115cdn.com/s/share1', note: '示例作品 2160p' }] },
        results: [
          { url: 'https://115.com/s/share1?password=AB12' },
          { url: 'https://115cdn.com.example.invalid/s/forged' },
          { url: 'https://115.com/s/share2', note: '示例作品 提取码：xYz9' },
        ],
      });
    },
  });
  const output = plain(source.search({ ...query, limit: 2 }));
  assert.deepEqual(output.items.map(x => [x.title, x.link_type, x.share_code]), [
    ['示例作品 2160p', '115', 'AB12'], ['示例作品 提取码：xYz9', '115', 'xYz9'],
  ]);
  assert.equal(source.calls.length, 2);
  assert.deepEqual(plain(source.search({ ...query, link_types: ['magnet'] })), { items: [] });
  assert.equal(source.calls.length, 2);
});

test('全盘在会话拒绝时更新一次，区分站点错误和无资源', () => {
  let tokens = 0;
  let searches = 0;
  const source = loadPlugin('balge.quanpan', {
    fetch(url) {
      if (url.endsWith('/api/auth/token')) {
        tokens++;
        return result({ token: 'fixture-token-' + tokens });
      }
      if (++searches === 1) return result(null, 403);
      if (searches === 2) return result({ merged_by_type: { '115': [] } });
      return result(null, 429);
    },
  });
  assert.deepEqual(plain(source.search(query)), { items: [] });
  assert.throws(() => source.search(query), /请求过于频繁|限流/);
  assert.equal(tokens, 2);
});

test('SeedHub 返回磁力及延迟百度分享，仅在选中后读取链接页', () => {
  const source = loadPlugin('balge.seedhub', {
    fetch(url) {
      const path = new URL(url).pathname;
      if (path.startsWith('/s/')) return html(fixtureSearch);
      if (path === '/movies/101/') return html(fixtureDetail);
      assert.equal(new URL(url).search, '?redirect_to=pan_id_202');
      return html('<script>const panLink = "https://pan.baidu.com/s/1fixture?pwd=aB12";</script>');
    },
  });
  const items = plain(source.search(query)).items;
  assert.equal(source.calls.length, 2);
  assert.deepEqual(items.map(item => item.link_type).sort(), ['baidupan', 'magnet']);
  assert.deepEqual(items.find(item => item.link_type === 'magnet').magnets, [fixtureMagnet]);
  const baidu = items.find(item => item.link_type === 'baidupan');
  assert.ok(baidu.resolve_token);
  assert.equal(baidu.share_link, undefined);
  const baiduResult = { share_link: 'https://pan.baidu.com/s/1fixture', share_code: 'aB12' };
  assert.deepEqual(plain(source.resolve({ token: baidu.resolve_token })), baiduResult);
  assert.deepEqual(plain(source.resolveLink({ token: baidu.resolve_token })), baiduResult);
  assert.equal(source.calls.length, 4);
});

test('SeedHub 保留站点验证错误，拒绝跨站链接和不支持的查询类型', () => {
  const source = loadPlugin('balge.seedhub', {
    fetch(url) {
      assert.match(url, /^https:\/\/(hubdog|sidhub|seedog|seeduck)\.cc\//);
      return { ...html('<title>Just a moment...</title>', 403), headers: { 'cf-mitigated': 'challenge' } };
    },
  });
  assert.deepEqual(plain(source.search({ ...query, link_types: ['115'] })), { items: [] });
  assert.equal(source.calls.length, 0);
  assert.throws(() => source.search(query), /访问验证/);
  const forged = source.MP.token({ origin: 'https://example.invalid', ref: 'pan_id_202', type: 'baidupan' });
  assert.equal(plain(source.resolve({ token: forged })).error.kind, 'rejected');
});

test('SeedHub 使用宿主配置的 FlareSolverr，并拒绝返回的站外页面', () => {
  const requested = [];
  let outside = false;
  const source = loadPlugin('balge.seedhub', {
    fetch: () => ({ ...html('<title>Just a moment...</title>', 403), headers: { 'cf-mitigated': 'challenge' } }),
    flaresolverr: {
      available: true,
      get(url, options) {
        requested.push(url);
        assert.ok(options.max_timeout >= 5000 && options.max_timeout <= 20_000);
        return { ...html(url.includes('/movies/') ? fixtureDetail : fixtureSearch),
          url: outside ? 'https://example.invalid/' : url };
      },
    },
  });
  const items = plain(source.search({ ...query, link_types: ['magnet'] })).items;
  assert.equal(items.length, 1);
  assert.deepEqual(requested.map(url => new URL(url).pathname), [
    '/s/' + encodeURIComponent(query.keyword) + '/', '/movies/101/',
  ]);
  outside = true;
  assert.throws(() => source.search(query), /页面地址异常/);
});

test('SeedHub 的验证服务连接失败只尝试一次，错误不暴露服务地址', () => {
  let calls = 0;
  const source = loadPlugin('balge.seedhub', {
    fetch: () => ({ ...html('<title>Just a moment...</title>', 403), headers: { 'cf-mitigated': 'challenge' } }),
    flaresolverr: {
      available: true,
      get() {
        calls++;
        throw new Error('Post http://example.invalid:8191/v1: dial tcp: connection refused');
      },
    },
  });
  assert.throws(() => source.search(query), { message: 'SeedHub：无法连接 FlareSolverr，请检查服务地址和运行状态。' });
  assert.equal(calls, 1);
});

test('SeedHub 给验证服务足够的启动时间并单独报告验证超时', () => {
  let started = false;
  let requestedTimeout;
  const source = loadPlugin('balge.seedhub', {
    remainingMs: () => started ? 4500 : 30_000,
    fetch: () => ({ ...html('<title>Just a moment...</title>', 403), headers: { 'cf-mitigated': 'challenge' } }),
    flaresolverr: {
      available: true,
      get(_url, options) {
        started = true;
        requestedTimeout = options.max_timeout;
        throw new Error('Challenge solve timeout');
      },
    },
  });
  assert.throws(() => source.search(query), /访问验证超时/);
  assert.equal(requestedTimeout, 20_000);
});

test('SeedHub 允许配置单次验证时限，且受宿主剩余时间约束', () => {
  for (const [configured, remainingMs, expected] of [
    ['45', 60_000, 45_000], [45, 30_000, 29_000], [60, null, 60_000], [61, 90_000, 20_000],
  ]) {
    const timeouts = [];
    const source = loadPlugin('balge.seedhub', {
      settings: { verification_timeout: configured },
      remainingMs,
      fetch: () => ({ ...html('<title>Just a moment...</title>', 403), headers: { 'cf-mitigated': 'challenge' } }),
      flaresolverr: {
        available: true,
        get(url, options) {
          timeouts.push(options.max_timeout);
          return { ...html('<title>SeedHub</title><div class="content"></div>'), url };
        },
      },
    });
    assert.deepEqual(plain(source.search(query)), { items: [] });
    assert.deepEqual(timeouts, [expected]);
  }
});

test('SeedHub 依序切换四个搜索镜像，换链仍用找到作品的镜像', () => {
  const source = loadPlugin('balge.seedhub', {
    fetch(url) {
      const address = new URL(url);
      if (address.hostname !== 'seeduck.cc') return html('unavailable', 503);
      if (address.pathname.startsWith('/s/')) return html(fixtureSearch);
      if (address.pathname === '/movies/101/') return html(fixtureDetail);
      return html('<script>const panLink = "https://pan.baidu.com/s/1fixture?pwd=aB12";</script>');
    },
  });
  const { items } = plain(source.search({ ...query, link_types: ['baidupan'] }));
  assert.equal(items.length, 1);
  assert.equal(plain(source.resolve({ token: items[0].resolve_token })).share_code, 'aB12');
  assert.deepEqual(source.calls.map(call => new URL(call.url).hostname),
    ['hubdog.cc', 'sidhub.cc', 'seedog.cc', 'seeduck.cc', 'seeduck.cc', 'seeduck.cc']);
});
