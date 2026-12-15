ALTER TABLE `outbox` ADD `failed` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `outbox` ADD `once` integer DEFAULT false NOT NULL;