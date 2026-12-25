import { Component, inject, signal } from '@angular/core';
import { Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { Store } from '@ngrx/store';
import { AuthService } from './core/auth/auth.service';
import { NotificationService } from './core/notifications/notification.service';
import { OfflineSessionCoordinator } from './core/offline/offline-session.coordinator';
import { SyncEngineActions } from './features/sync/state/sync.actions';
import { syncFeature } from './features/sync/state/sync.reducer';
import { ConfirmDialog } from './features/sync/ui/confirm-dialog/confirm-dialog';
import { ConflictDialog } from './features/sync/ui/conflict-dialog/conflict-dialog';
import { FailedOpsPanel } from './features/sync/ui/failed-ops-panel/failed-ops-panel';
import { OfflineBanner } from './features/sync/ui/offline-banner/offline-banner';

@Component({
  imports: [
    RouterOutlet,
    RouterLink,
    RouterLinkActive,
    OfflineBanner,
    FailedOpsPanel,
    ConflictDialog,
    ConfirmDialog,
  ],
  selector: 'app-root',
  styleUrl: './app.scss',
  templateUrl: './app.html',
})
export class App {
  protected readonly auth = inject(AuthService);
  protected readonly notifications = inject(NotificationService);
  private readonly router = inject(Router);
  private readonly store = inject(Store);
  private readonly session = inject(OfflineSessionCoordinator);
  private readonly pendingCount = this.store.selectSignal(syncFeature.selectPendingCount);

  /** Number of unsynced changes the user is being asked about; null = no dialog. */
  protected readonly confirmingLogout = signal<number | null>(null);
  protected loggingOut = false;

  logout(): void {
    const pending = this.pendingCount();
    if (pending > 0) this.confirmingLogout.set(pending);
    else void this.completeLogout();
  }

  protected cancelLogout(): void {
    this.confirmingLogout.set(null);
  }

  protected confirmLogout(): void {
    this.confirmingLogout.set(null);
    void this.completeLogout();
  }

  protected logoutMessage(count: number): string {
    return `${count} ${count === 1 ? 'change has' : 'changes have'} not been synced and will be lost.`;
  }

  private async completeLogout(): Promise<void> {
    if (this.loggingOut) return;
    this.loggingOut = true;
    try {
      await this.session.logout();
    } finally {
      this.loggingOut = false;
    }
    this.store.dispatch(SyncEngineActions.reset());
    await this.router.navigate(['/login']);
  }
}
