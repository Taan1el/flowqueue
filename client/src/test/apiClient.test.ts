import { describe, it, expect, vi, afterEach } from 'vitest';
import { api } from '../services/api.js';

describe('api.listJobs', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubFetch() {
    const fetchMock = vi.fn().mockResolvedValue({
      json: async () => ({ success: true, data: [], meta: { total: 0 } }),
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('sends limit and offset when a later page is asked for', async () => {
    const fetchMock = stubFetch();
    await api.listJobs({ status: 'completed', limit: 50, offset: 100 });
    expect(fetchMock).toHaveBeenCalledWith('/api/jobs?status=completed&limit=50&offset=100');
  });

  it('sends a cursor and returns the page position and next cursor', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      json: async () => ({ success: true, data: [], meta: { total: 120, limit: 50, offset: 50, next_cursor: 'abc_-1' } }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const page = await api.listJobs({ limit: 50, cursor: 'xyz_-9' });
    expect(fetchMock).toHaveBeenCalledWith('/api/jobs?limit=50&cursor=xyz_-9');
    expect(page).toEqual({ jobs: [], total: 120, offset: 50, nextCursor: 'abc_-1' });
  });

  it('leaves out an offset of 0 and unset filters', async () => {
    const fetchMock = stubFetch();
    await api.listJobs({ limit: 50, offset: 0 });
    expect(fetchMock).toHaveBeenCalledWith('/api/jobs?limit=50');
  });
});

describe('error answers', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const answer = (status: number, type: string, body: string, extra: Record<string, string> = {}) =>
    new Response(body, { status, headers: { 'Content-Type': type, ...extra } });

  it('reads an application/problem+json answer as JSON and shows its message', async () => {
    const problem = { type: 'about:blank', title: 'Bad Request', status: 400, detail: 'queue_name is required', success: false, error: 'queue_name is required' };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(answer(400, 'application/problem+json; charset=utf-8', JSON.stringify(problem))));
    await expect(api.enqueueJob({ queue_name: '', name: 'x' })).rejects.toThrow('queue_name is required');
  });

  it('falls back to detail when a problem answer has no error field', async () => {
    const problem = { type: 'about:blank', title: 'Conflict', status: 409, detail: 'Only dead-lettered jobs can be replayed' };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(answer(409, 'application/problem+json', JSON.stringify(problem))));
    await expect(api.retryJob('j1')).rejects.toThrow('Only dead-lettered jobs can be replayed');
  });

  it('still reads a plain application/json answer', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(answer(200, 'application/json', JSON.stringify({ success: true, data: [] }))));
    await expect(api.getQueues()).resolves.toEqual([]);
  });

  it('says what happened when the answer is not JSON, and reads Retry-After on a 429', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(answer(502, 'text/html', '<html>Bad gateway</html>')));
    await expect(api.getQueues()).rejects.toThrow('The server answered 502 and did not send JSON.');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(answer(429, 'text/plain', 'slow down', { 'Retry-After': '12' })));
    await expect(api.getQueues()).rejects.toThrow('Too many requests. Try again in 12 seconds.');
  });
});
