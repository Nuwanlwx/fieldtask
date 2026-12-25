import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { API_BASE_URL } from './api-config';
import type { PagedResult } from './models/paged-result';
import type { TaskDetailDto, TaskListItemDto } from './models/task.models';
import { makeTask } from './offline/testing/offline-fixtures';
import { SYNC_REQUEST } from './offline/sync-http-context';
import { TaskApiService } from './task-api.service';

const URL = `${API_BASE_URL}/tasks`;

describe('TaskApiService', () => {
  let api: TaskApiService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    api = TestBed.inject(TaskApiService);
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  const pageOf = (page: number, count: number, total: number): PagedResult<TaskListItemDto> => ({
    items: Array.from({ length: count }, (_, i) => makeTask(page * 1000 + i)),
    total,
    page,
    pageSize: 100,
  });

  it('getTasks sends technicianId', () => {
    api.getTasks({ technicianId: 7, page: 2 }).subscribe();
    const req = http.expectOne((r) => r.url === URL);
    expect(req.request.params.get('technicianId')).toBe('7');
    expect(req.request.params.get('page')).toBe('2');
    req.flush(pageOf(2, 0, 0));
  });

  it('changeStatus PUTs the dto with Idempotency-Key and the sync context', () => {
    const dto = { status: 'Done' as const, rowVersion: 'rv-1' };
    let result: TaskDetailDto | undefined;
    api.changeStatus(12, dto, 'key-1').subscribe((r) => (result = r));
    const req = http.expectOne(`${URL}/12/status`);
    expect(req.request.method).toBe('PUT');
    expect(req.request.body).toEqual(dto);
    expect(req.request.headers.get('Idempotency-Key')).toBe('key-1');
    expect(req.request.context.get(SYNC_REQUEST)).toBe(true);
    const body = { ...makeTask(12), notes: [] };
    req.flush(body);
    expect(result).toEqual(body);
  });

  describe('getAllTasksForTechnician', () => {
    const expectPage = (page: number) => {
      const req = http.expectOne((r) => r.url === URL && r.params.get('page') === String(page));
      expect(req.request.params.get('technicianId')).toBe('7');
      expect(req.request.params.get('pageSize')).toBe('100');
      return req;
    };

    it('returns one page', () => {
      let all: TaskListItemDto[] | undefined;
      api.getAllTasksForTechnician(7).subscribe((r) => (all = r));
      expectPage(1).flush(pageOf(1, 3, 3));
      expect(all).toHaveLength(3);
    });

    it('returns an empty list when there are no tasks', () => {
      let all: TaskListItemDto[] | undefined;
      api.getAllTasksForTechnician(7).subscribe((r) => (all = r));
      expectPage(1).flush(pageOf(1, 0, 0));
      expect(all).toEqual([]);
    });

    it('walks several pages and concatenates in order', () => {
      let all: TaskListItemDto[] | undefined;
      api.getAllTasksForTechnician(7).subscribe((r) => (all = r));
      expectPage(1).flush(pageOf(1, 100, 250));
      expect(all).toBeUndefined();
      expectPage(2).flush(pageOf(2, 100, 250));
      expectPage(3).flush(pageOf(3, 50, 250));
      expect(all).toHaveLength(250);
      expect(all![0].id).toBe(1000);
      expect(all![249].id).toBe(3049);
    });

    it('stops at the exact boundary (total = 200 makes two requests)', () => {
      let all: TaskListItemDto[] | undefined;
      api.getAllTasksForTechnician(7).subscribe((r) => (all = r));
      expectPage(1).flush(pageOf(1, 100, 200));
      expectPage(2).flush(pageOf(2, 100, 200));
      expect(all).toHaveLength(200);
    });

    it('propagates an error from a later page', () => {
      let error: unknown;
      api.getAllTasksForTechnician(7).subscribe({ error: (e) => (error = e) });
      expectPage(1).flush(pageOf(1, 100, 250));
      expectPage(2).flush('x', { status: 500, statusText: 'err' });
      expect((error as { status: number }).status).toBe(500);
    });
  });
});
