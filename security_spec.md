# Cozyland Studio Security Specification (Phase 0 TDD)

## 1. Data Invariants
1. **User Root Ownership**: `/users/{userId}` can only be read, created, or updated by `request.auth.uid == userId` with `request.auth.token.email_verified == true`. No cross-user reads or directory listing of `/users`.
2. **Master Gate Parent Synchronization**: Every subcollection (`/users/{userId}/preferences/{prefId}`, `/users/{userId}/episodes/{episodeId}`, `/users/{userId}/voiceProfiles/{profileId}`, `/users/{userId}/audioLabItems/{itemId}`) requires the parent `/users/{userId}` document to exist and match `request.auth.uid == userId`.
3. **Immutable Ownership & Timestamps**: `ownerUid` and `createdAt` (`request.time` on create) cannot be altered on update; `updatedAt` must equal `request.time`.
4. **Strict Key & Type Enforcement**: No shadow/ghost fields allowed (`hasAll` + `hasOnly` on create; `affectedKeys().hasOnly(...)` on update). All strings enforce `.size()` limits; all arrays enforce bounded `.size()` limits.
5. **Path Hardening**: All document IDs (`userId`, `prefId`, `episodeId`, `profileId`, `itemId`) must match `^[a-zA-Z0-9_-]+$` and `size() <= 128` on single-document operations.
6. **Backend & Cache Audio Isolation**: Binary WAV/audio files are isolated per Firebase UID on the Express backend (`.cozyland-data/users/{uid}/...` behind `verifyIdToken` + path confinement) and in browser IndexedDB caches keyed by `${uid}::${kind}::${assetId}` without paid Firebase Storage.

## 2. Adversarial "Dirty Dozen" Payloads (All Must Yield PERMISSION_DENIED)
1. Unauthenticated read/write to `/users/uidA/episodes/ep-1`.
2. Unverified email (`email_verified: false`) attempting create/update on `/users/uidA/episodes/ep-1`.
3. Cross-user read (`uidB` reading `/users/uidA/episodes/ep-1` or listing `/users/uidA/episodes`).
4. Cross-user PII read (`uidB` reading `/users/uidA`).
5. Identity spoofing (`uidA` creating `/users/uidA/episodes/ep-1` with `ownerUid: "uidB"`).
6. Ghost/shadow field injection on create (`isAdmin: true` or `extraField: 1` on `/users/uidA/voiceProfiles/vp-1`).
7. Shadow update attempting to mutate `ownerUid` or `createdAt` on an existing episode.
8. Client-forged timestamp (`createdAt: "2020-01-01T00:00:00Z"` instead of `request.time`).
9. Poisoned 1MB document ID (`/users/uidA/episodes/<2KB string>`).
10. Unbounded array injection (e.g., `dialogue` with 200 items exceeding max size `80`).
11. Orphaned subcollection write before `/users/{userId}` parent document exists.
12. Cross-user backend audio download or delete on `/api/audio/ep-1` or `/api/voice/lab/audio/lab-1` owned by `uidA` when requested by `uidB`.
