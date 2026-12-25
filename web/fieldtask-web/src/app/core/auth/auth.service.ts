import { HttpClient } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { Observable, tap } from 'rxjs';
import { API_BASE_URL } from '../api-config';
import { LoginRequest, LoginResponse } from './auth.models';

const STORAGE_KEY = 'fieldtask.auth';

interface StoredSession {
  token: string;
  username: string;
  role: string;
  userId: number;
  technicianId: number | null;
}

// Session lives in a signal (so templates/guards react to it) and is mirrored to localStorage
// (so a page refresh doesn't log the user out). The server never tracks sessions - the token
// itself is the only proof of login, so "logging out" here is just forgetting it locally.
@Injectable({ providedIn: 'root' })
export class AuthService {
  private readonly http = inject(HttpClient);
  private readonly router = inject(Router);
  private readonly session = signal<StoredSession | null>(loadSession());

  readonly isLoggedIn = computed(() => this.session() !== null);
  readonly username = computed(() => this.session()?.username ?? null);
  readonly role = computed(() => this.session()?.role ?? null);
  readonly userId = computed(() => this.session()?.userId ?? null);
  readonly technicianId = computed(() => this.session()?.technicianId ?? null);

  login(credentials: LoginRequest): Observable<LoginResponse> {
    return this.http
      .post<LoginResponse>(`${API_BASE_URL}/auth/login`, credentials)
      .pipe(tap((result) => this.setSession(result)));
  }

  // Forget the session. User-initiated logout is orchestrated by OfflineSessionCoordinator.logout()
  // (unsynced confirm in App, then stop sync and delete the offline DB, then this).
  logout(): void {
    this.clearSession();
  }

  // Token expired/rejected: forget the token and go to login. Unlike logout(), this must never
  // delete offline data (design 3.12).
  expireSession(): void {
    this.clearSession();
    this.router.navigate(['/login'], { queryParams: { returnUrl: this.router.url } });
  }

  getToken(): string | null {
    return this.session()?.token ?? null;
  }

  private clearSession(): void {
    this.session.set(null);
    localStorage.removeItem(STORAGE_KEY);
  }

  private setSession(result: LoginResponse): void {
    const session: StoredSession = {
      token: result.token,
      username: result.username,
      role: result.role,
      userId: result.userId,
      technicianId: result.technicianId ?? null,
    };
    this.session.set(session);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
  }
}

function loadSession(): StoredSession | null {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw) as Partial<StoredSession> | null;
    if (parsed && typeof parsed.token === 'string' && typeof parsed.userId === 'number') {
      return { ...(parsed as StoredSession), technicianId: parsed.technicianId ?? null };
    }
  } catch {
    // fall through: unreadable session is treated as logged out
  }
  // Legacy (no userId) or corrupt session: logged out, and cleared so it is not re-read.
  localStorage.removeItem(STORAGE_KEY);
  return null;
}
