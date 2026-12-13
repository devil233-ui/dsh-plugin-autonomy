import assert from 'node:assert/strict';
import test from 'node:test';
import { createPottery } from '../src/host/pottery.js';

interface Call {
  url: string;
  method: string;
  body: string;
  cookie: string;
}

function fakeFetch(plan: { login: number; write: number[]; id?: number }): {
  fetchImpl: typeof fetch;
  calls: Call[];
} {
  const calls: Call[] = [];
  let writeCount = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers as HeadersInit | undefined);
    calls.push({
      url,
      method: String(init?.method ?? 'GET'),
      body: String(init?.body ?? ''),
      cookie: headers.get('cookie') ?? '',
    });
    if (url.endsWith('/login')) {
      const status = plan.login;
      const ok = status === 302;
      return new Response('', {
        status,
        headers: ok ? { 'set-cookie': 'connect.sid=abc123; Path=/; HttpOnly' } : {},
      });
    }
    if (url.endsWith('/api/memory')) {
      const status = plan.write[Math.min(writeCount, plan.write.length - 1)];
      writeCount += 1;
      if (status === 302) return new Response('', { status: 302 });
      if (status === 200) {
        return new Response(JSON.stringify({ success: true, id: plan.id ?? 42, message: 'Memory saved successfully' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ success: false, error: 'not logged in' }), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`unexpected url ${url}`);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const base = () => ({ url: 'http://127.0.0.1:3100/', password: 'pw' });
const fragment = () => ({ title: '愿望（2026-12-13）', content: '想留一件只有我会放的东西。', tags: ['wish'] });

test('pottery: 先登录再写片段，正文与标签原样送过去', async () => {
  const { fetchImpl, calls } = fakeFetch({ login: 302, write: [200] });
  const pottery = createPottery(base, () => {}, { fetchImpl });
  const result = await pottery.write(fragment());
  assert.equal(result.ok, true);
  assert.equal(result.id, 42);
  assert.deepEqual(calls.map((call) => call.url), ['http://127.0.0.1:3100/login', 'http://127.0.0.1:3100/api/memory']);
  assert.match(calls[0]!.body, /password=pw/);
  assert.equal(calls[1]!.cookie, 'connect.sid=abc123');
  const body = JSON.parse(calls[1]!.body) as Record<string, unknown>;
  assert.equal(body['title'], '愿望（2026-12-13）');
  assert.deepEqual(body['tags'], ['wish']);
  assert.equal(body['status'], 'permanent');
});

test('pottery: 会话过期时重登一次再写', async () => {
  const { fetchImpl, calls } = fakeFetch({ login: 302, write: [302, 200] });
  const pottery = createPottery(base, () => {}, { fetchImpl });
  const result = await pottery.write(fragment());
  assert.equal(result.ok, true);
  assert.equal(calls.filter((call) => call.url.endsWith('/login')).length, 2);
  assert.equal(calls.at(-1)?.url, 'http://127.0.0.1:3100/api/memory');
});

test('pottery: 没配地址或口令时不发请求', async () => {
  const { fetchImpl, calls } = fakeFetch({ login: 302, write: [200] });
  const off = createPottery(() => ({ url: '', password: '' }), () => {}, { fetchImpl });
  assert.equal((await off.write(fragment())).ok, false);
  const half = createPottery(() => ({ url: 'http://127.0.0.1:3100', password: '' }), () => {}, { fetchImpl });
  assert.equal((await half.write(fragment())).ok, false);
  assert.equal(calls.length, 0);
});

test('pottery: 口令不对时不写，并说清是登录失败', async () => {
  const { fetchImpl, calls } = fakeFetch({ login: 401, write: [200] });
  const pottery = createPottery(base, () => {}, { fetchImpl });
  const result = await pottery.write(fragment());
  assert.equal(result.ok, false);
  assert.match(result.message ?? '', /登录失败/);
  assert.equal(calls.length, 1);
});

test('pottery: 站点拒绝时带回原因', async () => {
  const { fetchImpl } = fakeFetch({ login: 302, write: [400] });
  const pottery = createPottery(base, () => {}, { fetchImpl });
  const result = await pottery.write(fragment());
  assert.equal(result.ok, false);
  assert.match(result.message ?? '', /not logged in/);
});

test('pottery: 标题或正文为空时不发请求', async () => {
  const { fetchImpl, calls } = fakeFetch({ login: 302, write: [200] });
  const pottery = createPottery(base, () => {}, { fetchImpl });
  assert.equal((await pottery.write({ title: ' ', content: 'x' })).ok, false);
  assert.equal((await pottery.write({ title: 'x', content: '  ' })).ok, false);
  assert.equal(calls.length, 0);
});
