import { ApplicationConfig, provideBrowserGlobalErrorListeners, isDevMode } from '@angular/core';
import { provideRouter } from '@angular/router';
import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { routes } from './app.routes';
import { provideState, provideStore } from '@ngrx/store';
import { provideEffects } from '@ngrx/effects';
import { provideStoreDevtools } from '@ngrx/store-devtools';
import { correlationIdInterceptor } from './core/correlation-id.interceptor';
import { authInterceptor } from './core/auth/auth.interceptor';
import { provideServiceWorker } from '@angular/service-worker';
import { provideOffline } from './core/offline/provide-offline';
import { syncFeature } from './features/sync/state/sync.reducer';
import { SyncEffects } from './features/sync/state/sync.effects';

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideRouter(routes),
    provideHttpClient(withInterceptors([correlationIdInterceptor, authInterceptor])),
    provideStore(),
    provideState(syncFeature),
    provideEffects(SyncEffects),
    provideOffline(),
    provideStoreDevtools({ maxAge: 25, logOnly: !isDevMode() }),
    // B12: gate on environment.offline.enabled && !isDevMode()
    provideServiceWorker('ngsw-worker.js', {
      enabled: false,
      registrationStrategy: 'registerWhenStable:30000',
    }),
  ],
};
