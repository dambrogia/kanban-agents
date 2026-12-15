CREATE TABLE `outbox` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`key` text NOT NULL,
	`level` text NOT NULL,
	`message` text NOT NULL,
	`ticket` text,
	`created_at` text NOT NULL,
	`delivered` text NOT NULL,
	`attempts` integer NOT NULL,
	`next_attempt_at` text NOT NULL,
	`last_error` text,
	`done_at` text
);
--> statement-breakpoint
CREATE INDEX `outbox_key` ON `outbox` (`key`,`created_at`);--> statement-breakpoint
CREATE INDEX `outbox_due` ON `outbox` (`done_at`,`next_attempt_at`);--> statement-breakpoint
ALTER TABLE `tokens` ADD `last_seen_at` text;