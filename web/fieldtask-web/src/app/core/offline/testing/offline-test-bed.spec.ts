import { HttpClient } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { firstValueFrom } from 'rxjs';
import { CLOCK, ID_GENERATOR, RANDOM } from '../../clock';
import { FakeNoteHandler } from './fake-note.handler';
import { createOfflineTestBed, type OfflineTestBed } from './offline-test-bed';
import { makeOp } from './offline-fixtures';
import { OFFLINE_OP_HANDLERS } from '../ops/offline-op-handler';

describe('createOfflineTestBed', () => {
  let bed: OfflineTestBed;
  const created: OfflineTestBed[] = [];
  const dbNames: string[] = [];

  beforeEach(async () => {
    bed = createOfflineTestBed({ extraHandlers: [FakeNoteHandler] });
    created.push(bed);
    dbNames.push(bed.db.name);
    await bed.ready;
  });

  afterEach(async () => {
    await Promise.all(created.splice(0).map((b) => b.destroy()));
  });

  it('runs requests through the real interceptors with an expected-request wrapper', async () => {
    const http = TestBed.inject(HttpClient);
    const result = firstValueFrom(http.get('http://x.test/ping'));
    const expected = bed.api.expect('GET', 'http://x.test/ping');
    expected.respond(200, { ok: true });

    await expect(result).resolves.toEqual({ ok: true });
    expect(expected.request.request.headers.get('X-Correlation-Id')).toBeTruthy();
    expect(expected.request.request.headers.get('Authorization')).toBe('Bearer test-token');
  });

  it('surfaces a network error as status 0', async () => {
    const http = TestBed.inject(HttpClient);
    const result = firstValueFrom(http.get('http://x.test/ping')).catch((e) => e.status);
    bed.api.expect('GET', 'http://x.test/ping').networkError();
    await expect(result).resolves.toBe(0);
  });

  it('registers extra handlers and deterministic tokens', () => {
    expect(TestBed.inject(OFFLINE_OP_HANDLERS).map((h) => h.type)).toEqual([
      'changeStatus',
      'fakeNote',
    ]);
    expect(TestBed.inject(RANDOM)()).toBe(0.5);
    const next = TestBed.inject(ID_GENERATOR);
    expect([next(), next()]).toEqual(['op-1', 'op-2']);
  });

  it('drives CLOCK and timers from one fake clock', () => {
    const start = TestBed.inject(CLOCK).now();
    let fired = false;
    setTimeout(() => (fired = true), 5_000);

    bed.clock.advance(5_000);

    expect(TestBed.inject(CLOCK).now()).toBe(start + 5_000);
    expect(fired).toBe(true);
  });

  it('flush runs pending timers', async () => {
    let fired = false;
    setTimeout(() => (fired = true), 60_000);
    await bed.flush();
    expect(fired).toBe(true);
  });

  it('gives every test its own database (1/2)', async () => {
    await bed.outbox.add(makeOp('op-1', 'server:1'));
    expect(await bed.outbox.all()).toHaveLength(1);
  });

  it('gives every test its own database (2/2)', async () => {
    expect(await bed.outbox.all()).toEqual([]);
    expect(new Set(dbNames).size).toBe(dbNames.length);
  });
});
