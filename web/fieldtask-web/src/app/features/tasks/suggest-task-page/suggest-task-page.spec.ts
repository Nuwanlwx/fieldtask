import { provideHttpClient } from '@angular/common/http';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Store, provideStore } from '@ngrx/store';
import { of } from 'rxjs';
import { TaskApiService } from '../../../core/task-api.service';
import { ConnectivityActions } from '../../sync/state/sync.actions';
import { syncFeature } from '../../sync/state/sync.reducer';
import { SuggestTaskPage } from './suggest-task-page';

describe('SuggestTaskPage offline gating (US-13)', () => {
  let fixture: ComponentFixture<SuggestTaskPage>;
  let store: Store;
  const api = { suggestTask: vi.fn(), createTask: vi.fn() };
  const draft = { title: 'Fix AC', priority: 2, summary: 's', possibleDuplicates: [] };

  const el = () => fixture.nativeElement as HTMLElement;
  const submit = () => el().querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const setOnline = (online: boolean) => {
    store.dispatch(ConnectivityActions.onlineChanged({ online }));
    fixture.detectChanges();
  };

  beforeEach(() => {
    api.suggestTask.mockReset().mockReturnValue(of(draft));
    api.createTask.mockReset().mockReturnValue(of({ id: 1 }));
    TestBed.configureTestingModule({
      imports: [SuggestTaskPage],
      providers: [
        provideHttpClient(),
        provideRouter([]),
        provideStore({ [syncFeature.name]: syncFeature.reducer }),
        { provide: TaskApiService, useValue: api },
      ],
    });
    store = TestBed.inject(Store);
    fixture = TestBed.createComponent(SuggestTaskPage);
    fixture.componentInstance.complaintText.set('leaking AC');
    fixture.detectChanges();
  });

  it('online: submit enabled, no reason shown, suggestion requested', () => {
    setOnline(true);
    expect(submit().disabled).toBe(false);
    expect(el().querySelector('#ai-offline-reason')).toBeNull();
    expect(submit().getAttribute('aria-describedby')).toBeNull();
    fixture.componentInstance.getSuggestion();
    expect(api.suggestTask).toHaveBeenCalledTimes(1);
  });

  it('offline: submit disabled, reason shown and linked, nothing sent on attempt', () => {
    setOnline(false);
    expect(submit().disabled).toBe(true);
    const reason = el().querySelector('#ai-offline-reason');
    expect(reason?.textContent).toContain('AI suggestions need a connection');
    expect(submit().getAttribute('aria-describedby')).toBe('ai-offline-reason');

    const dispatch = vi.spyOn(store, 'dispatch');
    fixture.componentInstance.getSuggestion();
    expect(api.suggestTask).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('going back online re-enables submit and hides the reason', () => {
    setOnline(false);
    setOnline(true);
    expect(submit().disabled).toBe(false);
    expect(el().querySelector('#ai-offline-reason')).toBeNull();
  });

  it('offline: existing draft stays visible but create is disabled and does not call the API', () => {
    setOnline(true);
    fixture.componentInstance.getSuggestion();
    fixture.detectChanges();
    setOnline(false);

    expect(el().querySelector('.draft')).not.toBeNull();
    const create = el().querySelector<HTMLButtonElement>('.actions button')!;
    expect(create.disabled).toBe(true);
    expect(create.getAttribute('aria-describedby')).toBe('ai-offline-reason');
    fixture.componentInstance.confirmAndCreate();
    expect(api.createTask).not.toHaveBeenCalled();

    setOnline(true);
    expect(el().querySelector<HTMLButtonElement>('.actions button')!.disabled).toBe(false);
  });
});
