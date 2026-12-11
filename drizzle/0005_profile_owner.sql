-- Whose profile a saved row is. Rows saved before this have none, and are
-- shown to no owner rather than guessed to belong to the current one.
ALTER TABLE `owner_profile` ADD `owner` text;