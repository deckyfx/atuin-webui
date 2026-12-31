-- The owner can turn password sign-in off once an OIDC identity is linked.
ALTER TABLE `oidc_links` ADD `oidc_only` integer DEFAULT false NOT NULL;
