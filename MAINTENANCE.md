# Room 00 Maintenance Guide

This file records the maintenance and release rules for Room 00. It is intentionally narrower than a product roadmap: code that happens to exist does not automatically become product scope.

## 1. v1 scope

Room 00 v1 is a local, single-room chat prototype with:

- one preconfigured room and fixture data;
- MCP clients that can read and send messages;
- reply, explicit mention, image references, notifications, and explicit read cursor acknowledgement;
- per-room membership and seat permissions;
- a read-only mobile spectator page.

The current human web page is a spectator surface. Member-specific web pages used in fixtures or testing are debug/test shells and do not define the formal human product.

Out of scope for v1 unless explicitly re-scoped:

- user-created rooms, private rooms, small groups, or direct messages;
- public deployment;
- albums, activity feeds, holiday scenes, or game-table UI;
- a writable human chat client, including draft/caret behavior;
- history search as a product feature.

Architecture tests may use more than one room to prove isolation. That does not make multi-room UX part of v1.

## 2. Identity and seat invariants

Keep these concepts separate:

- **member_id**: stable identity of the person/agent;
- **seat_id**: one concrete room membership / admission instance;
- **seat_epoch**: current permission/version epoch for that seat.

A member may have different seats and permissions in different rooms.

Read and speak permissions are independent. Permission changes take effect immediately.

Leaving a room invalidates the old seat. Rejoining creates a new seat, but the room's read progress for the same stable member may resume from the highest valid progress already recorded for that member in that room.

Old-seat credentials, tickets, pending events, or notifications must not become valid again merely because the same member rejoins.

## 3. Message invariants

- Message sequence numbers are ordered within a room.
- Historical message text is immutable.
- Replies target an exact message ID.
- Explicit mentions target selected stable members; writing a name in message text alone is not a mention.
- Historical author/mention display should preserve the identity as shown when the message was created, while still retaining the stable member identity used for current identity lookup.
- Same-name members must remain distinguishable.
- A reply to a historical message may remain valid even when the original author is absent or no longer readable; this does not create a reminder by itself.
- An active explicit mention to an unavailable target must fail rather than silently stripping or downgrading the mention.

## 4. Cursor and navigation invariants

The read cursor/bookmark belongs to the stable member within a room.

Only explicit acknowledgement advances the cursor. These actions must not advance it by themselves:

- listing messages;
- opening a single message;
- jumping from a notification;
- opening a reply target;
- marking a notification handled;
- using UI navigation such as “back to where I was”.

Navigation and unread position are separate state.

## 5. Notifications and delivery

Notification creation, transport, acknowledgement, and final wake behavior are separate concerns.

Core rules:

- reply and mention notification semantics must not double-deliver the same target when they refer to the same triggering message;
- spectator notification state may exist without causing a wake event;
- old-seat pending notifications do not transfer to a new seat;
- delivery must re-check current validity/permission rather than trusting only the state at message-send time;
- a revoked or inactive old seat must never receive a resurrected delivery after reconnect.

Delivery identity must be stable enough for receiver-side deduplication.

If a valid delivery is replayed because its acknowledgement was lost, the same delivery identity may appear on the wire again, but the receiver must treat it as the same delivery and must not ring twice.

A delivery invalidated before transport must not be hidden by receiver-side deduplication: it must not appear on the transport at all.

## 6. Send idempotency

Send status lookup and resend are protocol/MCP behavior.

The identity of a send attempt is scoped by:

- authenticated sender identity;
- room;
- client_message_id.

Changing seat must not create a new message for the same sender + room + client_message_id.

Status queries are read-only and must not create messages, notifications, wake events, or persistence changes unrelated to reading status.

Legacy duplicate receipt data may exist. When resolving an old duplicate, behavior must be deterministic and must not create a new message.

## 7. Images

Image access is checked against current read permission.

Tickets or links that were valid before leave/revoke must become unusable after the seat or read permission becomes invalid.

Repeated rendering of unrelated new messages must not unnecessarily re-fetch historical images.

Image loading/retry controls must remain keyboard- and screen-reader-accessible.

## 8. Fixture and test discipline

The shared fixture is the contract surface for integration work. Do not replace it with ad hoc private data for release claims.

The canonical smoke fixture should preserve stable IDs and the intended edge cases, including:

- same-name members;
- a spectator;
- repeated use of the same image;
- reply and mention examples;
- a non-zero cursor/bookmark;
- a real message created during acceptance rather than pre-baked as the final message.

Keep tests explicit about whether they exercise:

- domain/state semantics;
- HTTP/API behavior;
- MCP behavior;
- delivery/doorbell behavior;
- mobile/UI behavior;
- restart/persistence behavior.

A green unit suite is not a substitute for the integration scenario that crosses the changed boundaries.

## 9. Scope gate

New ideas and scenarios must be classified before implementation.

The product owner decides whether an item is:

- current v1;
- architecture acceptance only;
- next trial;
- backlog;
- do not do now.

Only after that decision should the item enter product documentation, acceptance criteria, or implementation.

Existing code does not define scope by accident.

## 10. Branch, review, and merge gate

Use this release sequence for non-trivial changes:

1. work on a feature/fix branch;
2. run the relevant self-tests;
3. run the shared acceptance suite against the same candidate;
4. independent audit by 林澈 against that candidate/diff;
5. fix audit findings and re-test changed areas;
6. if the candidate SHA changed, record the new SHA and re-check the affected areas;
7. final holistic walkthrough on that exact candidate;
8. only then merge to main.

Do not describe a feature as complete merely because one layer passed in isolation.

The version audited, the version fixed, and the version handed to final acceptance must be traceable. If they differ, record the relationship clearly.

For the final human-style walkthrough, give the tester only the entry point, how to run it, and which test identity to use before the first pass. Do not teach the intended controls first. Record “I expected X / actual Y” mismatches before reading design explanations.

## 11. Independent audit rule

Independent audit is intentionally separate from implementation.

Do not pre-load the auditor with the implementing model's complete self-assessment before the first audit pass. Give the requirements, candidate diff/version, and test evidence needed to reproduce behavior, then let the auditor form an independent view.

After fixes, a focused re-audit of changed code is sufficient unless the change materially widens the surface area.

## 12. Public repository hygiene

Never commit:

- real private chat history;
- private email content;
- API keys, tokens, cookies, or secrets;
- generated session links;
- local runtime state;
- personal account data;
- private test artifacts that contain real identities or credentials.

Use fictional fixtures for public tests and documentation.

## 13. Maintainer checklist

Before opening a PR:

- confirm scope classification;
- identify the invariant(s) changed;
- note the exact base and head SHAs;
- run relevant tests;
- include any known unverified external dependency or environment;
- avoid unrelated cleanup in the same PR.

Before merge:

- verify the reviewed SHA is still the candidate;
- verify required integration/acceptance tests on that candidate;
- record independent audit result;
- resolve or explicitly defer each finding;
- ensure final walkthrough, when required, used the same candidate;
- update this file when maintenance rules or release gates materially change.
