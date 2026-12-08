---
name: release-deployment
description: Prepare FieldTask releases and CI/CD changes - GitHub Actions, Docker images, ACR, Azure Container Apps, Bicep, EF migrations in production. Use when changing the pipeline, Dockerfiles or infra, or preparing a release.
---

# Release & Deployment (FieldTask)

## How deployment works today
`.github/workflows/ci-cd.yml`: on push/PR to `master` -> `test` (dotnet test with a SQL Server service container).
On push to `master` or a manual run -> build and push `fieldtask-api` and `fieldtask-web` images to ACR (tags: sha + latest).
`deploy` (`az containerapp update` in `fieldtask-rg`) runs on a manual dispatch or when `vars.DEPLOY_ENABLED == 'true'`.
**So pushing to master can deploy to production.**
The API runs `db.Database.Migrate()` at startup, so a deployed image applies its migrations to the real DB.

## Release checklist
- [ ] API tests pass; `npm test` and `npm run build` pass for the web app (CI doesn't run these yet).
- [ ] Security review has no open Critical/High findings.
- [ ] Migrations are backward compatible with the currently running image (expand -> migrate -> contract); data backfills planned.
- [ ] New config keys added to Container App secrets/env and to `infra/main.bicep`; documented in README.
- [ ] `az bicep build --file infra/main.bicep` succeeds (if infra changed); what-if reviewed before applying.
- [ ] README / CHANGELOG updated.
- [ ] Rollback: redeploy the previous image sha with `az containerapp update --image ...:<previous-sha>`.
      Migrations do not roll back automatically, so say how to undo them.

## Known pipeline gaps to suggest when relevant
- No web job (npm ci, test, build) in CI.
- No dependency or vulnerability scan step.
- `latest` tag pushed alongside sha (deploys use sha, which is good).

## Hard rules
Never run `git push`, `docker push`, `az ...` that changes resources, or `dotnet ef database update` against a
non-local DB. Prepare the change and the exact commands, and hand them to the human.
