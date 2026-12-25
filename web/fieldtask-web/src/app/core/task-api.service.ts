import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { EMPTY, Observable, expand, map, reduce } from 'rxjs';
import { syncRequestContext } from './offline/sync-http-context';
import { API_BASE_URL } from './api-config';
import { PagedResult } from './models/paged-result';
import {
  AssignTaskDto,
  ChangeTaskStatusDto,
  CreateTaskDto,
  SuggestTaskRequestDto,
  TaskDetailDto,
  TaskListItemDto,
  TaskStatus,
  TaskSuggestionDto,
} from './models/task.models';

export interface GetTasksParams {
  page?: number;
  pageSize?: number;
  status?: TaskStatus;
  search?: string;
  technicianId?: number;
}

const ALL_TASKS_PAGE_SIZE = 100;

@Injectable({ providedIn: 'root' })
export class TaskApiService {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = `${API_BASE_URL}/tasks`;

  getTasks(params: GetTasksParams = {}): Observable<PagedResult<TaskListItemDto>> {
    let httpParams = new HttpParams();
    if (params.page) httpParams = httpParams.set('page', params.page);
    if (params.pageSize) httpParams = httpParams.set('pageSize', params.pageSize);
    if (params.status) httpParams = httpParams.set('status', params.status);
    if (params.search) httpParams = httpParams.set('search', params.search);

    if (params.technicianId) httpParams = httpParams.set('technicianId', params.technicianId);

    return this.http.get<PagedResult<TaskListItemDto>>(this.baseUrl, { params: httpParams });
  }

  /** Walks every page for one technician and emits the full list once (offline cache refresh). */
  getAllTasksForTechnician(technicianId: number): Observable<TaskListItemDto[]> {
    const fetchPage = (page: number) =>
      this.getTasks({ technicianId, page, pageSize: ALL_TASKS_PAGE_SIZE });
    return fetchPage(1).pipe(
      // An empty page also stops the walk, so a shrinking list can never loop forever.
      expand((result) =>
        result.items.length > 0 && result.page * result.pageSize < result.total
          ? fetchPage(result.page + 1)
          : EMPTY,
      ),
      map((result) => result.items),
      reduce((all, items) => all.concat(items), [] as TaskListItemDto[]),
    );
  }

  getTask(id: number): Observable<TaskDetailDto> {
    return this.http.get<TaskDetailDto>(`${this.baseUrl}/${id}`);
  }

  createTask(dto: CreateTaskDto): Observable<TaskDetailDto> {
    return this.http.post<TaskDetailDto>(this.baseUrl, dto);
  }

  assignTask(id: number, dto: AssignTaskDto): Observable<TaskDetailDto> {
    return this.http.put<TaskDetailDto>(`${this.baseUrl}/${id}/assign`, dto);
  }

  /** Per-request Idempotency-Key (not an auth/correlation header, so set here). Used by the sync engine. */
  changeStatus(
    id: number,
    dto: ChangeTaskStatusDto,
    idempotencyKey: string,
  ): Observable<TaskDetailDto> {
    return this.http.put<TaskDetailDto>(`${this.baseUrl}/${id}/status`, dto, {
      headers: { 'Idempotency-Key': idempotencyKey },
      context: syncRequestContext(),
    });
  }

  deleteTask(id: number): Observable<void> {
    return this.http.delete<void>(`${this.baseUrl}/${id}`);
  }

  suggestTask(dto: SuggestTaskRequestDto): Observable<TaskSuggestionDto> {
    return this.http.post<TaskSuggestionDto>(`${this.baseUrl}/suggest`, dto);
  }
}
