import {
  ApiResponse,
  EnqueueJobDto,
  Job,
  JobPriority,
  JobStatus,
  Queue,
  QueueMetrics,
  QueueProfile,
  UpdateQueueDto,
  WebhookDelivery,
  WebhookSubscription,
} from '../../../shared/types.js';

export interface QueueWithStats extends Queue {
  active_jobs: number;
  queued_jobs: number;
  dlq_jobs: number;
}

/** One page of GET /api/jobs. */
export interface JobPage {
  jobs: Job[];
  /** Every job that matches the filters, on any page. */
  total: number;
  /** Position of the first returned job among all matches, counting from 0. */
  offset: number;
  /** Pass back as `cursor` for the next older page; null on the last page. */
  nextCursor: string | null;
}

export interface JobWithAttempts extends Job {
  attempts_list?: {
    id: string;
    attempt_number: number;
    status: 'processing' | 'completed' | 'failed';
    worker_id: string;
    started_at: string;
    finished_at?: string | null;
    duration_ms?: number | null;
    error?: string | null;
  }[];
}

const API_BASE = '/api';

export const api = {
  async getMetrics(): Promise<QueueMetrics> {
    const res = await fetch(`${API_BASE}/metrics`);
    const json: ApiResponse<QueueMetrics> = await res.json();
    if (!json.success || !json.data) throw new Error(json.error || 'Failed to fetch metrics');
    return json.data;
  },

  async getQueues(): Promise<QueueWithStats[]> {
    const res = await fetch(`${API_BASE}/queues`);
    const json: ApiResponse<QueueWithStats[]> = await res.json();
    if (!json.success || !json.data) throw new Error(json.error || 'Failed to fetch queues');
    return json.data;
  },

  async getQueueProfile(id: string, windowMinutes = 60): Promise<QueueProfile> {
    const res = await fetch(`${API_BASE}/queues/${encodeURIComponent(id)}/profile?window_minutes=${windowMinutes}`);
    const json: ApiResponse<QueueProfile> = await res.json();
    if (!json.success || !json.data) throw new Error(json.error || 'Failed to fetch the queue profile');
    return json.data;
  },

  async updateQueue(id: string, updates: UpdateQueueDto): Promise<Queue> {
    const res = await fetch(`${API_BASE}/queues/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updates),
    });
    const json: ApiResponse<Queue> = await res.json();
    if (!json.success || !json.data) throw new Error(json.error || 'Failed to update queue');
    return json.data;
  },

  async listJobs(params?: {
    queue_id?: string;
    status?: JobStatus;
    priority?: JobPriority;
    search?: string;
    limit?: number;
    offset?: number;
    /** meta.next_cursor from an earlier page. Not combined with offset. */
    cursor?: string;
  }): Promise<JobPage> {
    const searchParams = new URLSearchParams();
    if (params?.queue_id) searchParams.set('queue_id', params.queue_id);
    if (params?.status) searchParams.set('status', params.status);
    if (params?.priority) searchParams.set('priority', params.priority);
    if (params?.search) searchParams.set('search', params.search);
    if (params?.limit) searchParams.set('limit', String(params.limit));
    if (params?.offset) searchParams.set('offset', String(params.offset));
    if (params?.cursor) searchParams.set('cursor', params.cursor);

    const res = await fetch(`${API_BASE}/jobs?${searchParams.toString()}`);
    const json: ApiResponse<Job[]> & { meta?: { total: number; offset: number; next_cursor: string | null } } = await res.json();
    if (!json.success || !json.data) throw new Error(json.error || 'Failed to fetch jobs');
    return {
      jobs: json.data,
      total: json.meta?.total ?? json.data.length,
      offset: json.meta?.offset ?? 0,
      nextCursor: json.meta?.next_cursor ?? null,
    };
  },

  async getJob(id: string): Promise<JobWithAttempts> {
    const res = await fetch(`${API_BASE}/jobs/${id}`);
    const json: ApiResponse<JobWithAttempts> = await res.json();
    if (!json.success || !json.data) throw new Error(json.error || 'Failed to fetch job');
    return json.data;
  },

  async enqueueJob(dto: EnqueueJobDto): Promise<{ job: Job; duplicate: boolean }> {
    const res = await fetch(`${API_BASE}/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(dto),
    });
    const json: ApiResponse<Job> & { meta?: { idempotent_duplicate?: boolean } } = await res.json();
    if (!json.success || !json.data) throw new Error(json.error || 'Failed to enqueue job');
    return { job: json.data, duplicate: Boolean(json.meta?.idempotent_duplicate) };
  },

  async retryJob(id: string): Promise<Job> {
    const res = await fetch(`${API_BASE}/jobs/${id}/retry`, { method: 'POST' });
    const json: ApiResponse<Job> = await res.json();
    if (!json.success || !json.data) throw new Error(json.error || 'Failed to retry job');
    return json.data;
  },

  async getWebhookSubscriptions(): Promise<WebhookSubscription[]> {
    const res = await fetch(`${API_BASE}/webhooks/subscriptions`);
    const json: ApiResponse<WebhookSubscription[]> = await res.json();
    if (!json.success || !json.data) throw new Error(json.error || 'Failed to fetch webhook subscriptions');
    return json.data;
  },

  async getWebhookDeliveries(): Promise<WebhookDelivery[]> {
    const res = await fetch(`${API_BASE}/webhooks/deliveries`);
    const json: ApiResponse<WebhookDelivery[]> = await res.json();
    if (!json.success || !json.data) throw new Error(json.error || 'Failed to fetch webhook deliveries');
    return json.data;
  },

  async triggerTestWebhook(subscriptionId: string, event: string): Promise<WebhookDelivery> {
    const res = await fetch(`${API_BASE}/webhooks/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription_id: subscriptionId, event }),
    });
    const json: ApiResponse<WebhookDelivery> = await res.json();
    if (!json.success || !json.data) throw new Error(json.error || 'Failed to trigger test webhook');
    return json.data;
  },
};

export type FlowQueueApi = typeof api;
