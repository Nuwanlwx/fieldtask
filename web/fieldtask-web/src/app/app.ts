import { Component, inject } from '@angular/core';
import { Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { AuthService } from './core/auth/auth.service';
import { NotificationService } from './core/notifications/notification.service';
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
  ],
  selector: 'app-root',
  styleUrl: './app.scss',
  templateUrl: './app.html',
})
export class App {
  protected readonly auth = inject(AuthService);
  protected readonly notifications = inject(NotificationService);
  private readonly router = inject(Router);

  logout(): void {
    this.auth.logout();
    this.router.navigate(['/login']);
  }
}
