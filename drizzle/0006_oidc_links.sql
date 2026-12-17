-- Pocket ID (or any OpenID Connect) identities the owner linked for sign-in.
CREATE TABLE `oidc_links` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`owner` text NOT NULL,
	`issuer` text NOT NULL,
	`subject` text NOT NULL,
	`label` text,
	`created_at` integer NOT NULL,
	`last_used_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_oidc_links_identity` ON `oidc_links` (`issuer`,`subject`);