CREATE TABLE workspace_owner (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  account_id TEXT NOT NULL UNIQUE REFERENCES accounts(id) ON DELETE RESTRICT,
  password_hash TEXT NOT NULL
);
--> statement-breakpoint
DELETE FROM sessions;
