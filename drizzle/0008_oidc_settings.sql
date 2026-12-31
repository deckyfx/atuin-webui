-- Sign-in with OIDC as saved on Settings > Authentication (one row, or none).
CREATE TABLE `oidc_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`enabled` integer NOT NULL,
	`issuer` text NOT NULL,
	`client_id` text NOT NULL,
	`client_secret` text NOT NULL,
	`button_text` text NOT NULL,
	`public_url` text NOT NULL,
	`updated_at` integer NOT NULL
);
