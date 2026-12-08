---
name: angular-ngrx-conventions
description: How to write frontend code in FieldTask's Angular 22 app - standalone components, signals with NgRx createFeature/effects, api services, routing, SCSS, Vitest. Use whenever adding or changing code under web/fieldtask-web.
---

# Angular + NgRx Conventions (FieldTask)

## Structure
- `src/app/core/`: api services (`task-api.service.ts`), auth (guard, interceptor, service), models, interceptors, notifications.
- `src/app/features/<feature>/`: `<name>-page/` components (`.ts/.html/.scss/.spec.ts`), `<feature>.routes.ts`, `state/`.

## Components
- Standalone, `imports: [...]`, `templateUrl` + `styleUrl`, class named `XxxPage` for routed pages.
- `private readonly store = inject(Store)`; state via `store.selectSignal(feature.selectX)`; dispatch page actions.
- Local unsubmitted form state lives in the component; the store holds the applied state.
- Always render loading, error and empty states.
- Use `@if` / `@for` control flow in templates; `track` on every `@for`.

## State (NgRx)
- Actions: `createActionGroup` split into `XxxPageActions` (user intent) and `XxxApiActions` (results: success/failure).
- Reducer: `createFeature({ name, reducer })` so selectors are generated; derived selectors via `extraSelectors`.
- Effects: `inject(Actions)`, `switchMap` for loads (cancel stale), `concatMap`/`exhaustMap` for writes;
  always `catchError` -> failure action with a readable message (use the `ProblemDetails` `title`/`detail` and `correlationId`).
- Register the feature state and effects in the feature routes' `providers`.

## HTTP
- Only in `core/*-api.service.ts`; base URL from `api-config.ts`/environment; typed with `core/models`.
- The auth and correlation-id interceptors already apply; don't add headers by hand.

## Style
Prettier (printWidth 100, single quotes) - run `npx prettier --write` on changed files. Component-scoped SCSS.
For new UI, also apply the `frontend-design` skill if it is installed.

## Done means
`npm test -- --watch=false` and `npm run build` pass in `web/fieldtask-web`.
