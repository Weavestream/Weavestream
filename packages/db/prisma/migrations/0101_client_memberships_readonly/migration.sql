-- A client user's memberships are READONLY.
--
-- Membership writes refuse FULL for a client user, and a role change to
-- CLIENT_USER downgrades FULL. A FULL row from before those rules stayed, and
-- would give write access again if the user's role later changed to one that
-- honours FULL (a contractor, for example). The permission resolver already
-- treats a client user's FULL row as READONLY; this makes the stored rows
-- agree, in the same way a role change does (every row of the user, revoked
-- ones included).

UPDATE "memberships" m
   SET "role" = 'READONLY',
       "updated_at" = now()
  FROM "users" u
 WHERE u."id" = m."user_id"
   AND u."role" = 'CLIENT_USER'
   AND m."role" = 'FULL';
