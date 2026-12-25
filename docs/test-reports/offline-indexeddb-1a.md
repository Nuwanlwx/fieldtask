# Test report: offline mode slice 1a (backend)

Date: 2026-12-25. Branch `feature/offline-indexeddb` (all 1a changes uncommitted). Tester: QA agent, independent of the developer.
Inputs: `docs/requirements/offline-indexeddb.md` (ACs, Decisions), `docs/design/offline-indexeddb.md` (section 2, task list A1-A10, "Gate 1 decisions: APPROVED").
No production code was changed (see "Mutation checks": all mutated files were restored byte for byte, verified with md5).

## 1. Scope (what counts as 1a)

ACs: US-2.1 and US-2.7 (server side: `technicianId` filter, all pages, stable order), US-3.1 (server side: `RowVersion` on list items),
US-4.1-4.7, US-5.1-5.10, US-6.6 (login `UserId`/`TechnicianId`, JWT `sub`/`technicianId`), US-13.2 (xUnit part: no `[Idempotent]` on suggest),
US-13.3 (AI gate unchanged, existing tests green). That is 23 ACs.
Gate 1 decisions: #1, #2, #3, #4, #5, #7, #11, #12. Accepted defaults: Q1 (user-technician link), Q2/Q3 (who/which transitions), Q7 (24 h retention),
Q8 (header mandatory, only on the status endpoint), Q9 (5xx not stored).
Out of scope: everything under `web/`, US-1, US-2.2-2.6, US-3.2-3.5, US-6.1-6.5, US-7 to US-12, US-14, Gate 1 #6/#8/#9/#10, Q4-Q6, Q10-Q15.

## 2. Commands and results

| Command | Result |
|---|---|
| `dotnet test api/FieldTask.Tests/FieldTask.Tests.csproj` (before adding tests) | `Passed!  - Failed: 0, Passed: 150, Skipped: 0, Total: 150, Duration: 58 s` |
| `dotnet ef migrations has-pending-model-changes --project api/FieldTask.Api` | `No changes have been made to the model since the last migration.` |
| `dotnet test api/FieldTask.Tests/FieldTask.Tests.csproj` (after adding tests) | `Passed!  - Failed: 0, Passed: 213, Skipped: 0, Total: 213, Duration: 2 m 1 s` |
| `dotnet ef migrations script AddUserTechnicianLink AddUsers` and `... AddIdempotencyRecords AddUserTechnicianLink` (Down, script only, no DB) | Both generate valid SQL: drop FK/index/column, `DROP TABLE [IdempotencyRecords]`, history row removed. Not executed against a database. |

The web suite was not run (slice 1b, out of scope). CI runs only the API tests.
The migrations' Up path is exercised: `AuthApiFactory` boots `Program.cs`, which runs `Migrate()` + seed on a throwaway database for every endpoint test class.
`SqlServerTestDatabase` uses `EnsureCreated()` (model, not migrations).

## 3. Traceability matrix

Test names are `Class.Method`. "Dev" = tests written by the developer, "QA" = added in this review (`Slice1aGapTests.cs`; classes `ChangeStatusGapServiceTests`, `Slice1aGapEndpointTests`, `SeederBackfillGapTests`).

| AC / decision | Test(s) | Verdict |
|---|---|---|
| US-2.1 server: list filtered by technician | Dev `TaskServiceTests.GetTasks_FiltersByTechnicianId`, `AuthEndpointTests.GetTasks_TechnicianIdFilter_...WithRowVersion`. QA `GetTasks_TechnicianIdWithStatusSearchAndPaging_ReturnsExactSliceWithoutOverlap`, `GetTasks_UnknownTechnicianId_ReturnsEmptyPage_NotUnfilteredList`, `GetTasks_TechnicianIdCombinedWithStatusSearchAndPaging_Endpoint`, `GetTasks_NonIntegerTechnicianId_Returns400_AndNoToken_Returns401` | Covered (QA closed the combination/paging/empty/400/401 gaps) |
| US-2.7 server: all pages, stable order, page size 100 | Dev `GetTasks_PagesHaveStableOrder_WhenCreatedAtTies`. QA `GetTasks_PageSize100_ReturnsUpTo100_AndAbove100FallsBackToDefault`, paging assertions in the combined tests | Covered |
| US-3.1 server: list item carries RowVersion | Dev `GetTasks_ItemsCarryRowVersion`. QA endpoint test asserts list `RowVersion` equals the detail `RowVersion` | Covered |
| US-4.1 200 + new rowVersion | Dev `ChangeStatusEndpointTests.ChangeStatus_TechnicianOwnTask_Returns200WithNewRowVersion`, `..._ManagerReopensToOpen_Returns200`, service `Technician_OwnTask_AssignedDoneToggle_Succeeds`. QA `ChangeStatus_ManagerWalksThroughEveryStatus_...`, `Success_ReturnsFullDetail_AndLeavesTitleNotesTechnicianUntouched`, `ChangeStatus_NumericStatusThatIsDefined_IsAccepted` | Covered |
| US-4.2 stale -> 409, `correlationId`, shared helper, task unchanged | Dev `ChangeStatus_StaleRowVersion_Returns409WithCorrelationIdAndCurrent`, `SameStatusWithStaleRowVersion_...`, `ConflictResultsTests.Assign_StaleRowVersion_Returns409...`. QA `ChangeStatus_Conflict409_CurrentEqualsGetByIdIncludingNotesAndTechnicianName` (full `current` shape, task unchanged, problem+json) | Covered. Caveat: only the pre-check path is tested; the `DbUpdateConcurrencyException` race branch is not reachable from a test (see section 7) |
| US-4.3 404 shape | Dev `ChangeStatus_UnknownTask_Returns404ProblemDetails`, service `UnknownTask_ReturnsTaskNotFound`. QA `CheckOrder_NotFoundBeatsForbidden_...`, `CheckOrder_NotFoundBeatsConflict_...` | Covered |
| US-4.4 400 for missing/malformed rowVersion or undefined status | Dev `ChangeStatus_InvalidBody_Returns400` (6 cases, status code only). QA `ChangeStatus_InvalidBody_Returns400ProblemDetailsWithCorrelationId_AndTaskUnchanged` (10 cases: empty body, `null`, null/empty/10-byte rowVersion, `"Foo"`, `0`, `99`, null status; asserts problem+json, `correlationId`, task unchanged) | Covered (QA strengthened) |
| US-4.5 401 / 403 | Dev `ChangeStatus_NoToken_Returns401`, `ChangeStatus_TokenWithoutUserId_Returns401`, `ChangeStatus_TechnicianNotOwner_Returns403`. QA `ChangeStatus_InvalidTokens_Return401_AndCreateNoIdempotencyRecord` (garbage, wrong signing key, expired), `ChangeStatus_AfterReassignment_OldOwner403_...` | Covered |
| US-4.6 controller thin, outcome enum, `IClock` | Read `TasksController.ChangeStatus` (switch over `ChangeStatusOutcome`, no try/catch), `TaskService.ChangeStatusAsync` (no `DateTime.*`; `grep` finds none in new code) | Review-only: satisfied by inspection |
| US-4.7 no-op change still concurrency-checked | Dev `SameStatusWithStaleRowVersion_ReturnsConflict...`, `Technician_SameStatusWithCurrentRowVersion_SucceedsAndBumpsRowVersion`. QA `ChangeStatus_SameStatusStale_Returns409_SameStatusCurrent_Returns200AndBumpsRowVersion`, `Technician_OwnTask_AllNineTransitions` | Covered (pre-check path and "no-op write reaches DB"; race path caveat as in 4.2) |
| US-5.1 key required -> 400 | Dev `Status_MissingIdempotencyKey_Returns400WithCorrelationId` (also asserts task untouched), `Status_InvalidIdempotencyKey_Returns400` (5 cases). QA `Status_TwoIdempotencyKeyHeaders_Returns400_AndTaskUnchanged` | Covered |
| US-5.2 response + hash stored under (UserId, K) | Dev `Status_FirstSuccessfulCall_StoresResponseAndRequestHashUnderUserAndKey` (user, status, exact body, content type, 64-hex hash, ExpiresAt = +24 h), store tests | Covered |
| US-5.3 replay, no second modification, no rowVersion bump | Dev `Status_SameKeyAndBody_ReplaysIdenticalResponseAndRunsTheActionOnce` (body, status, content type, header, rowVersion unchanged, one service log line). QA `Status_Transition422_ReplayHasIdenticalBody_AndTaskUnchanged`, `Status_Conflict409_ReplayDoesNotModifyTask_AndStillCarriesFirstCurrent` | Covered |
| US-5.4 same key, other body -> 422 | Dev `Status_SameKeyDifferentBody_Returns422AndDoesNotExecute`, `Status_SameKeyAndBodyOnAnotherTask_Returns422`, `IdempotencyStoreTests.TryBegin_SameKeyDifferentHash_ReturnsHashMismatch` | Covered |
| US-5.5 per-user scope | Dev `Status_SameKeyUsedByAnotherUser_...`, `Status_AnotherUserReusingMyKeyOnMyTask_...`, `TryBegin_SameKeyOtherUser_...` | Covered |
| US-5.6 expiry via FakeClock | Dev `Status_KeyOlderThan24Hours_IsTreatedAsNewAndExecutesAgain` (replay at 23 h, new at 24 h), `TryBegin_AfterRetention_TreatsKeyAsNew`, `PurgeExpired_*`, `CleanupService_...PurgesExpiredRowsOnly` | Covered |
| US-5.7 concurrent identical requests, exactly one executes | Dev `IdempotencyStoreTests.TryBegin_ManyConcurrentRequestsSameKey_ExactlyOneStarts`, `IdempotencyFilterTests.ManyConcurrentIdenticalRequests_ExactlyOneExecutes`, `SecondRequestWhileFirstRuns_Returns429WithRetryAfter1_...` (probe endpoint). QA `Status_ManyConcurrentIdenticalRequests_TaskModifiedExactlyOnce` (8 parallel requests on the real status endpoint: only 200/429, one non-replayed 200, one service log line, one rowVersion bump, one record) | Covered (QA added the real-endpoint case; design 2.8 asked for it) |
| US-5.8 filter reusable | Dev: `IdempotencyFilterTests` exercise the filter on probe endpoints with no filter change. Read: filter has no endpoint-specific code | Review-only: satisfied by inspection + probe tests |
| US-5.9 migration included | `has-pending-model-changes` clean; `AddIdempotencyRecords` Up applied by every endpoint test class, Down script generated | Review-only: satisfied (Down not executed) |
| US-5.10 5xx / exception not stored, retry executes | Dev `UnhandledException_Returns500_AndRetryWithSameKeyExecutesAgain`, `Response503_IsNotStored_...`, `ResponseOverStorageCap_...`, `Abandon_*` | Covered (via probe controller; the status action itself cannot be made to throw) |
| US-6.6 login ids and JWT claims | Dev `AuthEndpointTests.Login_Technician_ReturnsUserIdAndTechnicianId`, `Login_Manager_...`, `Token_Technician_HasSubAndTechnicianIdClaims`, `Token_Manager_HasSubAndNoTechnicianIdClaim`, `JwtTokenServiceTests.*`. QA `Login_UserIdAndTechnicianId_MatchDatabaseRows` (ids equal the DB rows, not just "> 0") | Covered |
| US-13.2 suggest has no `[Idempotent]` | Dev `StatusEndpoint_IsIdempotent_ButSuggestIsNot` (attribute). QA `Suggest_WithIdempotencyKeyHeader_IsNeverReplayedOrStored_AndStillNeedsAuth` (behaviour: no replay header, no record, 401 anonymous, no task written; uses `FakeAiSuggestionService`) | Covered (SW part is manual, 1b) |
| US-13.3 AI gate unchanged | Existing `AiSuggestionServiceTests`, `TaskDraftValidatorTests`, `RateLimitTests`, `ExceptionHandlingMiddlewareTests` all green in the 213; QA suggest test above | Covered |
| Gate 1 #1 RowVersion on list DTO | see US-3.1 | Covered |
| Gate 1 #2 409 body has `current` | `ChangeStatus_StaleRowVersion_...Current`, `ConflictResultsTests.Assign_...`, QA full-shape test | Covered |
| Gate 1 #3 in progress -> 429 + `Retry-After: 1` | `SecondRequestWhileFirstRuns_Returns429WithRetryAfter1_...`, `TryBegin_WhileOtherRequestInProgress_ReturnsInProgress` | Covered |
| Gate 1 #4 order 404 -> 403 -> 409 -> 422, 422 body | Dev `CheckOrder_ForbiddenBeatsConflict`, `CheckOrder_ConflictBeatsTransitionNotAllowed`. QA `CheckOrder_NotFoundBeats...` (x2), `CheckOrder_ForbiddenBeatsTransitionNotAllowed_AndTaskUnchanged`, `CheckOrder_ForbiddenBeatsConflictAndTransition_AllThreeViolated` | Covered, all six pairs |
| Gate 1 #5 manager Assigned on unassigned -> 422 | Dev `Manager_AssignedOnTaskWithoutTechnician_...`, endpoint `..._Returns422`. QA `Manager_TaskWithoutTechnician_AssignedIsRejected_Others` (9 combinations, technician stays null) | Covered |
| Gate 1 #7 JWT uses `IClock` | Dev `CreateToken_ExpiryComesFromClock_PlusEightHours`, `Login_WithInjectedClock_IssuesTokenThatAuthenticates` | Covered |
| Gate 1 #11 migrations | see US-5.9 and section 2; `UserTechnicianLinkTests.UniqueIndex_*` pin the filtered index | Covered as code; not applied to any non-test DB |
| Gate 1 #12 key in Serilog LogContext for whole request | Dev `Status_IdempotencyKeyIsInTheLogScopeForTheWholeRequest_FirstExecutionAndReplay` | Covered |
| Q1 link + backfill | Dev `UserTechnicianLinkTests` (5). QA `Seed_UserAlreadyLinkedToAnotherTechnician_IsNotOverwritten`, `Seed_BackfillWithMissingTechnicianRow_DoesNotThrowAndLeavesUserUnlinked`, `DeletingATechnician_SetsUserTechnicianIdToNull_NotCascadeDelete` | Covered |
| Q2 / Q3 rules | Dev `TransitionPolicy_Table` + service tests. QA exhaustive 9x3 tables: technician (`Technician_OwnTask_AllNineTransitions`), manager with technician, manager without technician, each also asserting task/rowVersion unchanged on rejection | Covered |
| Q7 24 h retention | see US-5.6 | Covered |
| Q8 mandatory header, status endpoint only | US-5.1 tests + `StatusEndpoint_IsIdempotent_ButSuggestIsNot`; assign/create/delete have no attribute (grep) | Covered |
| Q9 5xx not stored, 4xx stored | US-5.10 tests, `Response4xx_IsStoredAndReplayed`, `Status_Conflict409_IsStoredAndReplayedWithOriginalBody`, `Status_Transition422_IsStoredAndReplayed` | Covered |

Totals: 23 ACs: 20 covered, 0 partially covered, 0 not covered, 3 review-only (US-4.6, US-5.8, US-5.9; satisfied by inspection).
14 decisions/defaults (8 Gate 1 + 6 defaults): 14 covered. Before QA additions, 4 items were only partly asserted (US-4.4 body/side effects, US-5.7 on the real endpoint, US-4.2 `current` shape, US-13.2 behaviour); these are now covered.

## 4. Tests added (63 test cases, all in `api/FieldTask.Tests/Slice1aGapTests.cs`, no existing test touched)

`ChangeStatusGapServiceTests` (36 cases):
`CheckOrder_NotFoundBeatsForbidden_UnlinkedTechnicianOnUnknownTask`, `CheckOrder_NotFoundBeatsConflict_StaleVersionOnUnknownTask`,
`CheckOrder_ForbiddenBeatsTransitionNotAllowed_AndTaskUnchanged`, `CheckOrder_ForbiddenBeatsConflictAndTransition_AllThreeViolated`,
`Technician_TaskReassignedToSomeoneElse_OldOwnerGetsForbidden_NewOwnerGetsConflictWithCurrent`, `Technician_OwnTask_AllNineTransitions` (9),
`Manager_TaskWithTechnician_AllNineTransitionsSucceed` (9), `Manager_TaskWithoutTechnician_AssignedIsRejected_Others` (9),
`Success_ReturnsFullDetail_AndLeavesTitleNotesTechnicianUntouched`, `GetTasks_TechnicianIdWithStatusSearchAndPaging_ReturnsExactSliceWithoutOverlap`,
`GetTasks_UnknownTechnicianId_ReturnsEmptyPage_NotUnfilteredList`, `GetTasks_PageSize100_ReturnsUpTo100_AndAbove100FallsBackToDefault`.

`Slice1aGapEndpointTests` (24 cases):
`ChangeStatus_InvalidBody_Returns400ProblemDetailsWithCorrelationId_AndTaskUnchanged` (10), `ChangeStatus_NumericStatusThatIsDefined_IsAccepted`,
`Status_TwoIdempotencyKeyHeaders_Returns400_AndTaskUnchanged`, `ChangeStatus_InvalidTokens_Return401_AndCreateNoIdempotencyRecord`,
`ChangeStatus_AfterReassignment_OldOwner403_NewOwner409WithCurrent_ThenNewOwnerSucceeds`, `ChangeStatus_Conflict409_CurrentEqualsGetByIdIncludingNotesAndTechnicianName`,
`ChangeStatus_SameStatusStale_Returns409_SameStatusCurrent_Returns200AndBumpsRowVersion`, `ChangeStatus_ManagerWalksThroughEveryStatus_EachReturns200WithNewRowVersion`,
`Status_Transition422_ReplayHasIdenticalBody_AndTaskUnchanged`, `Status_Conflict409_ReplayDoesNotModifyTask_AndStillCarriesFirstCurrent`,
`Status_ManyConcurrentIdenticalRequests_TaskModifiedExactlyOnce`, `GetTasks_TechnicianIdCombinedWithStatusSearchAndPaging_Endpoint`,
`GetTasks_NonIntegerTechnicianId_Returns400_AndNoToken_Returns401`, `Login_UserIdAndTechnicianId_MatchDatabaseRows`,
`Suggest_WithIdempotencyKeyHeader_IsNeverReplayedOrStored_AndStillNeedsAuth`.

`SeederBackfillGapTests` (3): `Seed_UserAlreadyLinkedToAnotherTechnician_IsNotOverwritten`, `Seed_BackfillWithMissingTechnicianRow_DoesNotThrowAndLeavesUserUnlinked`,
`DeletingATechnician_SetsUserTechnicianIdToNull_NotCascadeDelete`.

## 5. Mutation checks (production file mutated, filtered tests run, file restored; `md5sum -c` confirmed originals restored)

| # | Mutation | Result |
|---|---|---|
| 1 | `TaskStatusTransitions.IsAllowed`: technician rule `IsWorkState(current) && IsWorkState(target)` changed to `\|\|` | Caught: 9 failures (e.g. dev `TransitionPolicy_Table`, `ChangeStatus_TechnicianSettingOpen_Returns422`; QA `Technician_OwnTask_AllNineTransitions` for Open->Done, Open->Assigned, Assigned->Open, Done->Open) |
| 2 | `TaskService.ChangeStatusAsync`: ownership check (step 2) moved after the version check (step 3) | Caught: 4 failures (dev `CheckOrder_ForbiddenBeatsConflict`; QA `CheckOrder_ForbiddenBeatsConflictAndTransition_AllThreeViolated`, `Technician_TaskReassignedToSomeoneElse_...`, `ChangeStatus_AfterReassignment_...`) |
| 3 | `TaskService.ChangeStatusAsync`: line `db.Entry(task).Property(t => t.Status).IsModified = true;` removed | Caught: 4 failures, all "same status must still write and bump rowVersion" (dev `Technician_SameStatusWithCurrentRowVersion_SucceedsAndBumpsRowVersion`; QA `Technician_OwnTask_AllNineTransitions` Assigned->Assigned and Done->Done, `ChangeStatus_SameStatusStale_...`). Note: the stale-no-op 409 tests do NOT catch it (the pre-check answers first), see section 7 |
| 4 | `IdempotencyStore.TryBeginAsync`: hash-mismatch branch disabled (`if (false && ...)`; the filter only maps the store's outcome) | Caught: 4 failures (`Status_SameKeyDifferentBody_Returns422AndDoesNotExecute`, `Status_SameKeyAndBodyOnAnotherTask_Returns422`, `TryBegin_SameKeyDifferentHash_ReturnsHashMismatch`, log-scope test) |
| 5 (extra) | `IdempotencyStore.TryBeginAsync`: `r.UserId == userId` dropped from the lookup (cross-user replay) | Caught: 4 failures (`Status_SameKeyUsedByAnotherUser_...`, `Status_AnotherUserReusingMyKeyOnMyTask_...`, `TryBegin_SameKeyOtherUser_...`, log-scope test) |

5 of 5 mutations were caught. After restoring, the full suite was re-run: 213 passed.

## 6. Bugs found

None. No test fails against the current production code; no `_Bug` tests exist.

## 7. Gaps, observations and things not verified

1. **Race branch of `ChangeStatusAsync` is untested** (`catch (DbUpdateConcurrencyException)` and the `OriginalValue = rowVersion` write). The pre-check answers every sequential test first, so a write between the pre-check and `SaveChanges` cannot be produced without a hook in production code (the design test plan "race via two contexts" is not achievable as written). Mutation 3 shows the only protection for the `IsModified` line is the "no-op write bumps rowVersion" test; the real race protection (DB-level rowversion check) is verified only indirectly by the existing `AssignTaskAsync` concurrency test. Suggest: a small `DbContext` interceptor or `SaveChanges` seam in tests if the developer wants this pinned. Severity: low (the DB check is the same mechanism as assign).
2. **Replayable 400s.** A request that fails model binding (400) is stored under its key (status < 500, by the Q9 rule "4xx stored"). Retrying the same key with a corrected body gets 422, not execution. Correct per the design (client rotates keys), but the future client must never reuse a key after editing the payload. Not pinned by a test (design choice, no AC).
3. **Key comparison is probably case-insensitive** (SQL Server default collation on `varchar` key column), so keys differing only by case are the same key. Not probed; harmless for GUID keys. Mention in code review.
4. `IdempotencyCleanupService` timer loop is only covered via `CleanupService_IsRegisteredAsHostedService_AndPurgesExpiredRowsOnly` and `PurgeExpired_*`; the `PeriodicTimer` cadence is not tested.
5. Migration Down was checked only as generated SQL, not executed. Up is exercised by the endpoint tests on throwaway databases. Neither migration was applied to a non-test database (per CLAUDE.md gate).
6. Tokens issued before the upgrade (no `sub`): covered for `[Idempotent]` (401) but a technician-role pre-upgrade token on non-idempotent endpoints was not exercised (they do not use the claims).
7. README/`FieldTask.Api.http` accuracy (A10) was not reviewed here, only the code.
8. Tests that need `DateTime.UtcNow`-aligned clocks (JwtBearer checks real time) are inherently time-of-day independent but depend on the machine clock being sane.
