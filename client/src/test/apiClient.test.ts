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
