import { HttpError } from './errors.js';
import type { EnqueueJobDto, JobPriority, JobStatus, UpdateQueueDto } from '../../../shared/types.js';
import { PROFILE_WINDOW } from '../../../shared/queue-logic.js';
import { CURSOR_WITH_OFFSET_MESSAGE, decodeJobCursor, INVALID_CURSOR_MESSAGE, type JobCursor } from '../../../shared/job-cursor.js';

const PRIORITIES: JobPriority[] = ['high', 'normal', 'low'];
const STATUSES: JobStatus[] = ['queued', 'processing', 'completed', 'dlq'];

export const LIMITS = {
  maxDelaySeconds: 7 * 24 * 60 * 60,
  maxRetries: 20,
  maxConcurrency: 100,
  maxListLimit: 200,
  maxNameLength: 200,
  maxKeyLength: 200,
  maxIdLength: 100,
  maxSearchLength: 200,
  maxEvents: 50,
  maxEventLength: 100,
  maxUrlLength: 2000,
  maxSecretLength: 500,
  // Job payloads are free-form JSON; these keep one request from being a parser or memory trap.
  maxPayloadDepth: 10,
  maxPayloadNodes: 5000,
};

function bad(message: string): never {
  throw new HttpError(400, message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Rejects fields the route does not take, instead of dropping them without a word. */
function onlyFields(source: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(source)) {
    if (!allowed.includes(key)) bad(`Unknown ${where} ${JSON.stringify(key.slice(0, 50))}`);
  }
}

/** Query strings of routes that take no (or a fixed set of) parameters. */
export function expectQuery(query: Record<string, unknown>, allowed: readonly string[] = []): void {
  onlyFields(query, allowed, 'query parameter');
}

/** A path id: the ids this server makes are UUIDs, so a short plain-text allowlist is enough. */
export function parseId(value: unknown, field = 'id'): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]+$/.test(value) || value.length > LIMITS.maxIdLength) {
    bad(`${field} is not a valid id`);
  }
  return value;
}

/** Depth and size limits for free-form JSON. */
function checkJsonShape(value: unknown, field: string): void {
  let nodes = 0;
  const walk = (item: unknown, depth: number): void => {
    nodes += 1;
    if (nodes > LIMITS.maxPayloadNodes) bad(`${field} has too many values (limit ${LIMITS.maxPayloadNodes})`);
    if (depth > LIMITS.maxPayloadDepth) bad(`${field} is nested too deeply (limit ${LIMITS.maxPayloadDepth} levels)`);
    if (Array.isArray(item)) item.forEach((entry) => walk(entry, depth + 1));
    else if (typeof item === 'object' && item !== null) Object.values(item).forEach((entry) => walk(entry, depth + 1));
  };
  walk(value, 1);
}

function integerInRange(value: unknown, field: string, min: number, max: number): number {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) {
    bad(`${field} must be a whole number from ${min} to ${max}`);
  }
  return n;
}

function nonEmptyString(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string' || value.trim() === '') bad(`${field} is required`);
  if (value.length > maxLength) bad(`${field} must be at most ${maxLength} characters`);
  return value;
}

const ENQUEUE_FIELDS = ['queue_name', 'name', 'payload', 'priority', 'delay_seconds', 'max_retries', 'idempotency_key'] as const;

export function parseEnqueueBody(body: unknown): EnqueueJobDto {
  if (!isPlainObject(body)) bad('Request body must be a JSON object');
  onlyFields(body, ENQUEUE_FIELDS, 'field');
  const queue_name = nonEmptyString(body.queue_name, 'queue_name', LIMITS.maxNameLength);
  const name = nonEmptyString(body.name, 'name', LIMITS.maxNameLength);

  let payload: Record<string, unknown> = {};
  if (body.payload !== undefined && body.payload !== null) {
    if (!isPlainObject(body.payload)) bad('payload must be a JSON object');
    checkJsonShape(body.payload, 'payload');
    payload = body.payload;
  }

  const dto: EnqueueJobDto = { queue_name, name, payload };

  if (body.priority !== undefined && body.priority !== null && body.priority !== '') {
    if (!PRIORITIES.includes(body.priority as JobPriority)) bad(`priority must be one of ${PRIORITIES.join(', ')}`);
    dto.priority = body.priority as JobPriority;
  }
  if (body.delay_seconds !== undefined && body.delay_seconds !== null) {
    dto.delay_seconds = integerInRange(body.delay_seconds, 'delay_seconds', 0, LIMITS.maxDelaySeconds);
  }
  if (body.max_retries !== undefined && body.max_retries !== null) {
    dto.max_retries = integerInRange(body.max_retries, 'max_retries', 1, LIMITS.maxRetries);
  }
  if (body.idempotency_key !== undefined && body.idempotency_key !== null && body.idempotency_key !== '') {
    dto.idempotency_key = nonEmptyString(body.idempotency_key, 'idempotency_key', LIMITS.maxKeyLength);
  }
  return dto;
}

/** Reads the Idempotency-Key request header. A quoted value (the structured-header form) and a bare one both work. */
export function parseIdempotencyKeyHeader(value: string | string[] | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) bad('Send the Idempotency-Key header once');
  let key = value.trim();
  if (key.length >= 2 && key.startsWith('"') && key.endsWith('"')) key = key.slice(1, -1);
  if (key === '') bad('Idempotency-Key must not be empty');
  if (key.includes(',')) bad('Send the Idempotency-Key header once');
  if (key.length > LIMITS.maxKeyLength) bad(`Idempotency-Key must be at most ${LIMITS.maxKeyLength} characters`);
  if (!/^[\x21\x23-\x7e]+$/.test(key)) bad('Idempotency-Key must use printable characters without spaces or quotes');
  return key;
}

export function parseQueueUpdate(body: unknown): UpdateQueueDto {
  if (!isPlainObject(body)) bad('Request body must be a JSON object');
  onlyFields(body, ['is_paused', 'concurrency', 'max_retries'], 'field');
  const update: UpdateQueueDto = {};
  if (body.is_paused !== undefined) {
    if (typeof body.is_paused !== 'boolean') bad('is_paused must be true or false');
    update.is_paused = body.is_paused;
  }
  if (body.concurrency !== undefined) {
    update.concurrency = integerInRange(body.concurrency, 'concurrency', 1, LIMITS.maxConcurrency);
  }
  if (body.max_retries !== undefined) {
    update.max_retries = integerInRange(body.max_retries, 'max_retries', 1, LIMITS.maxRetries);
  }
  if (Object.keys(update).length === 0) bad('Provide is_paused, concurrency or max_retries');
  return update;
}

export interface JobListQuery {
  queue_id?: string;
  status?: JobStatus;
  priority?: JobPriority;
  search?: string;
  limit: number;
  offset: number;
  /** Set when the client pages with meta.next_cursor instead of an offset. */
  cursor?: JobCursor;
}

function single(value: unknown, field: string): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string') bad(`${field} must be a single value`);
  return value;
}

export function parseJobListQuery(query: Record<string, unknown>): JobListQuery {
  expectQuery(query, ['queue_id', 'status', 'priority', 'search', 'limit', 'offset', 'cursor']);
  const status = single(query.status, 'status');
  if (status !== undefined && !STATUSES.includes(status as JobStatus)) bad(`status must be one of ${STATUSES.join(', ')}`);
  const priority = single(query.priority, 'priority');
  if (priority !== undefined && !PRIORITIES.includes(priority as JobPriority)) {
    bad(`priority must be one of ${PRIORITIES.join(', ')}`);
  }
  const limitRaw = single(query.limit, 'limit');
  const offsetRaw = single(query.offset, 'offset');
  const cursorRaw = single(query.cursor, 'cursor');
  if (cursorRaw !== undefined && offsetRaw !== undefined) bad(CURSOR_WITH_OFFSET_MESSAGE);
  const cursor = cursorRaw === undefined ? undefined : decodeJobCursor(cursorRaw) ?? bad(INVALID_CURSOR_MESSAGE);
  const queueId = single(query.queue_id, 'queue_id');
  if (queueId !== undefined) parseId(queueId, 'queue_id');
  const search = single(query.search, 'search');
  if (search !== undefined && search.length > LIMITS.maxSearchLength) bad(`search must be at most ${LIMITS.maxSearchLength} characters`);
  return {
    queue_id: queueId,
    status: status as JobStatus | undefined,
    priority: priority as JobPriority | undefined,
    search,
    limit: limitRaw === undefined ? 50 : integerInRange(limitRaw, 'limit', 1, LIMITS.maxListLimit),
    offset: offsetRaw === undefined ? 0 : integerInRange(offsetRaw, 'offset', 0, Number.MAX_SAFE_INTEGER),
    cursor,
  };
}

/** `urlProblem` is the webhook service's check against private destinations; it returns a reason or null. */
export function parseSubscriptionBody(
  body: unknown,
  urlProblem: (url: string) => string | null = () => null
): { name: string; url: string; secret: string; events: string[] } {
  if (!isPlainObject(body)) bad('Request body must be a JSON object');
  onlyFields(body, ['name', 'url', 'secret', 'events'], 'field');
  const name = nonEmptyString(body.name, 'name', LIMITS.maxNameLength);
  const secret = nonEmptyString(body.secret, 'secret', LIMITS.maxSecretLength);
  const url = nonEmptyString(body.url, 'url', LIMITS.maxUrlLength);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    bad('url must be a valid http or https URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') bad('url must be a valid http or https URL');
  const problem = urlProblem(url);
  if (problem) {
    bad(`url ${problem}. Ask the operator to list the host in WEBHOOK_ALLOWED_HOSTS if it is meant to be reached.`);
  }
  if (!Array.isArray(body.events) || body.events.length === 0 || !body.events.every((e) => typeof e === 'string' && e.trim())) {
    bad('events must be a non-empty array of event names');
  }
  if (body.events.length > LIMITS.maxEvents) bad(`events can list at most ${LIMITS.maxEvents} names`);
  if (body.events.some((e: string) => e.length > LIMITS.maxEventLength)) bad(`event names must be at most ${LIMITS.maxEventLength} characters`);
  return { name, url, secret, events: body.events as string[] };
}

/** Body of POST /api/webhooks/test. */
export function parseTestTriggerBody(body: unknown): { subscription_id: string; event?: string; payload?: Record<string, unknown> } {
  if (body === undefined || body === null) bad('subscription_id is required');
  if (!isPlainObject(body)) bad('Request body must be a JSON object');
  onlyFields(body, ['subscription_id', 'event', 'payload'], 'field');
  if (typeof body.subscription_id !== 'string' || !body.subscription_id) bad('subscription_id is required');
  const subscription_id = parseId(body.subscription_id, 'subscription_id');
  const result: { subscription_id: string; event?: string; payload?: Record<string, unknown> } = { subscription_id };
  if (body.event !== undefined) {
    if (typeof body.event !== 'string' || !body.event.trim()) bad('event must be a non-empty string');
    if (body.event.length > LIMITS.maxEventLength) bad(`event must be at most ${LIMITS.maxEventLength} characters`);
    result.event = body.event;
  }
  if (body.payload !== undefined && body.payload !== null) {
    if (!isPlainObject(body.payload)) bad('payload must be a JSON object');
    checkJsonShape(body.payload, 'payload');
    result.payload = body.payload;
  }
  return result;
}

/** What the API shows in place of a signing secret. It does not depend on the secret, so no part of it leaks. */
export const MASKED_SECRET = '********';

export function maskSecret(_secret: string): string {
  return MASKED_SECRET;
}

/** `window_minutes` query parameter for the queue profile; defaults to an hour. */
export function parseProfileWindow(value: unknown, query?: Record<string, unknown>): number {
  if (query) expectQuery(query, ['window_minutes']);
  if (value === undefined || value === '') return PROFILE_WINDOW.defaultMinutes;
  return integerInRange(value, 'window_minutes', PROFILE_WINDOW.minMinutes, PROFILE_WINDOW.maxMinutes);
}
