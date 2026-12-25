import { Injectable } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { TaskDetailDto } from '../../models/task.models';
import {
  OFFLINE_OP_HANDLERS,
  provideOfflineOpHandler,
  type OfflineOpHandler,
} from './offline-op-handler';

function stub(type: string): new () => OfflineOpHandler<unknown, unknown> {
  @Injectable()
  class Stub implements OfflineOpHandler<unknown, unknown> {
    readonly type = type;
    send = () => Promise.resolve(null);
    applyOptimistic = (_op: unknown, view: never) => view;
    onSuccess = () => ({ server: {} as TaskDetailDto });
    describeConflict = () => [];
    rebase = (payload: unknown) => payload;
  }
  return Stub;
}

describe('provideOfflineOpHandler', () => {
  it('collects every registered handler in the multi token', () => {
    TestBed.configureTestingModule({
      providers: [provideOfflineOpHandler(stub('a')), provideOfflineOpHandler(stub('b'))],
    });

    expect(TestBed.inject(OFFLINE_OP_HANDLERS).map((h) => h.type)).toEqual(['a', 'b']);
  });

  it('resolves the same instance through the class and the token', () => {
    const Handler = stub('a');
    TestBed.configureTestingModule({ providers: [provideOfflineOpHandler(Handler)] });

    expect(TestBed.inject(OFFLINE_OP_HANDLERS)[0]).toBe(TestBed.inject(Handler));
  });

  it('keeps duplicate types visible so a registry check can detect them', () => {
    TestBed.configureTestingModule({
      providers: [provideOfflineOpHandler(stub('dup')), provideOfflineOpHandler(stub('dup'))],
    });

    const types = TestBed.inject(OFFLINE_OP_HANDLERS).map((h) => h.type);
    expect(types.filter((t) => t === 'dup')).toHaveLength(2);
  });

  it('is empty when nothing is registered', () => {
    TestBed.configureTestingModule({ providers: [] });
    expect(TestBed.inject(OFFLINE_OP_HANDLERS, [])).toEqual([]);
  });
});
