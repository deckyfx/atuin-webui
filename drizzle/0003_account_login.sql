-- Account sign-in: the dashboard's owner and its browser sessions.
--
-- drizzle-kit also emitted a rebuild of prune_audit here, because 0002 (a
-- hand-written migration) left no snapshot behind. 0002 already performed
-- exactly that rebuild, so it is omitted; 0003_snapshot.json records the
-- schema as it now stands, so the next generate starts from the truth.
CREATE TABLE `dashboard_owner` (
	`id` integer PRIMARY KEY NOT NULL,
	`username` text NOT NULL,
	`client_session_hash` text NOT NULL,
	`recorded_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `dashboard_sessions` (
	`id_hash` text PRIMARY KEY NOT NULL,
	`owner` text,
	`created_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_dashboard_sessions_expires` ON `dashboard_sessions` (`expires_at`);
