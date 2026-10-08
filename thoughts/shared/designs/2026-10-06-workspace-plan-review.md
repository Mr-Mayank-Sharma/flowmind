# Workspace isolation plan review

Date: 2026-10-06. Direct self-review under the user-approved Task-unavailable
exception. This reviews the plan, not implementation, sandbox certification or
user authorization. Source findings are read-only; no native worker was created.

## Files reviewed

- `thoughts/shared/plans/2026-10-06-tenant-workspace-isolation.md`
- `thoughts/shared/designs/2026-10-06-workspace-sandbox-audit.md`
- Parent product plan, current ledger and the inspected boundary source cited
  by the audit; exact tools router/Python/code-sandbox filenames confirmed.
- `packages/pipeline-engine/src/code-sandbox.ts` in full, including its current
  public environment allowlist, copied-data interface and cleanup/output paths.

## Overall assessment

APPROVE as a bounded implementation plan, subject to explicit user approval.

## Summary

The plan addresses the actual ownerless filesystem, native execution, approval
and session paths rather than treating consent, executable allowlisting or
Docker metadata as confinement. Proof gates precede consumer wiring; preserved
legacy data, unsupported capabilities and later whole-product work stay explicit.

## Issues

### Critical

None outstanding in the plan. Current source has release-blocking isolation
defects; they are recorded in the audit and are not approved for production.

### Major, repaired before approval

- Initial bounded-contract bullets referred to aggregate scratch/writeback
  budgets without concrete ceilings. The revised contract supplies byte/file/
  inode, protocol, persistent-storage and worker admission/expiry limits, plus
  restart reconciliation and explicit oversized-legacy preflight behavior.
- Initial native consent wording did not spell out command versus file scope.
  The revised contract requires separately declared canonical read/write scopes,
  filtered staging and current permission checks on every changed/deleted path.
  A shell grant is not an unrestricted filesystem or server-ceiling override.
- Preserving pure isolated-vm execution must not preserve unbounded host output
  or setup leaks. Audit now cites `code-sandbox.ts:44–67,69–99`; task 4.10 adds
  console/globals/return bounds, option validation and setup-failure cleanup.

### Minor, repaired before approval

- Task 3.4 now states the 60-second grant TTL rather than unspecified expiry.

### Open execution gates, not readiness claims

- FD confinement and actual worker behavior must pass the named adversarial
  tests. Native bubblewrap currently fails; Docker inspection is availability
  evidence only. Missing primitives/profile/image fails closed and a material
  change requires a revised approved plan.
- Rootful Docker daemon access remains trusted backend infrastructure; production
  restricted-broker deployment and kernel-escape assurance are not certified here.
- Public dependency/image downloads and additive disposable-schema changes are
  part of requested approval, not already-executed operations. Existing user
  data, unrelated services, production environment and paid calls stay excluded.

## Quality assessment

| Check | Status |
| --- | --- |
| Specific measurable goal | PASS: owner-derived boundaries and real negative/persistence tests |
| Verifiable decision sources | PASS under approved direct-research exception: inspected source, exact filenames and actual read-only probes; no invented delegation |
| Completeness | PASS: all known entry points, permission/session changes, failure/partial/restart/cancellation and explicit later-task limits |
| Actionability/dependencies | PASS: named packages/services/consumers, foundation proofs before wiring, concrete budgets and final gates |
| Review honesty | PASS: direct self-review, user approval still pending and no sandbox verification claimed |

## Positive observations

The scratch/writeback design bounds tenant disk use without exposing a writable
host directory. Explicit denial of operator database and native-plugin fallbacks
prevents repairing file paths while retaining equivalent privileged bypasses.
The plan preserves existing safe copied-data execution and user data rather than
rewriting the stack or deleting unsupported product capabilities.
