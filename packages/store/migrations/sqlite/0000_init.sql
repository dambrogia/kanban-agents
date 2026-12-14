CREATE TABLE `attachments` (
	`ticket` text NOT NULL,
	`name` text NOT NULL,
	`bytes` blob NOT NULL,
	`size` integer NOT NULL,
	`sha256` text NOT NULL,
	`is_text` integer NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`ticket`, `name`),
	FOREIGN KEY (`ticket`) REFERENCES `tickets`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `blockers` (
	`ticket` text NOT NULL,
	`position` integer NOT NULL,
	`blocking_ticket` text,
	`reason` text,
	`at` text NOT NULL,
	PRIMARY KEY(`ticket`, `position`),
	FOREIGN KEY (`ticket`) REFERENCES `tickets`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `blockers_blocking` ON `blockers` (`blocking_ticket`);--> statement-breakpoint
CREATE TABLE `board_counters` (
	`prefix` text PRIMARY KEY NOT NULL,
	`last` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `config_versions` (
	`version` integer PRIMARY KEY NOT NULL,
	`config` text NOT NULL,
	`applied_by` text NOT NULL,
	`applied_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `search_rows` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`ticket` text NOT NULL,
	FOREIGN KEY (`ticket`) REFERENCES `tickets`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `search_rows_ticket_unique` ON `search_rows` (`ticket`);--> statement-breakpoint
CREATE TABLE `ticket_log` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`ticket` text NOT NULL,
	`board` text NOT NULL,
	`at` text NOT NULL,
	`type` text NOT NULL,
	`entry` text NOT NULL,
	`activity` text,
	FOREIGN KEY (`ticket`) REFERENCES `tickets`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `ticket_log_ticket` ON `ticket_log` (`ticket`,`seq`);--> statement-breakpoint
CREATE INDEX `ticket_log_board` ON `ticket_log` (`board`,`at`);--> statement-breakpoint
CREATE TABLE `ticket_tags` (
	`ticket` text NOT NULL,
	`name` text NOT NULL,
	`value` text NOT NULL,
	PRIMARY KEY(`ticket`, `name`),
	FOREIGN KEY (`ticket`) REFERENCES `tickets`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `ticket_tags_value` ON `ticket_tags` (`name`,`value`);--> statement-breakpoint
CREATE TABLE `tickets` (
	`id` text PRIMARY KEY NOT NULL,
	`board` text NOT NULL,
	`title` text NOT NULL,
	`status` text NOT NULL,
	`priority` integer NOT NULL,
	`assignees` text NOT NULL,
	`taken_at` text,
	`wait_until` text,
	`hold` text,
	`pending_move` text,
	`visits` text NOT NULL,
	`version` integer NOT NULL,
	`created_by` text,
	`created_by_token` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`archived_at` text,
	`content` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `tickets_board` ON `tickets` (`board`,`archived_at`);--> statement-breakpoint
CREATE INDEX `tickets_open` ON `tickets` (`board`) WHERE "tickets"."archived_at" IS NULL;--> statement-breakpoint
CREATE TABLE `tokens` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`role` text NOT NULL,
	`secret_hash` text NOT NULL,
	`scope` text,
	`created_by` text,
	`created_at` text NOT NULL,
	`expires_at` text,
	`revoked_at` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `tokens_secret_hash_unique` ON `tokens` (`secret_hash`);