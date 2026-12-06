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

  it('leaves out an offset of 0 and unset filters', async () => {
    const fetchMock = stubFetch();
    await api.listJobs({ limit: 50, offset: 0 });
    expect(fetchMock).toHaveBeenCalledWith('/api/jobs?limit=50');
  });
});
