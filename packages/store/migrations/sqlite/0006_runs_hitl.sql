CREATE TABLE `run_models` (
	`run_id` text NOT NULL,
	`model` text NOT NULL,
	`input_tokens` integer NOT NULL,
	`output_tokens` integer NOT NULL,
	`cache_read_tokens` integer NOT NULL,
	`cache_write_tokens` integer NOT NULL,
	`cost_usd` real NOT NULL,
	PRIMARY KEY(`run_id`, `model`),
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `run_models_model` ON `run_models` (`model`,`run_id`);--> statement-breakpoint
CREATE TABLE `runs` (
	`id` text PRIMARY KEY NOT NULL,
	`ticket` text NOT NULL,
	`board` text NOT NULL,
	`dispatcher` text NOT NULL,
	`holder` text NOT NULL,
	`start_status` text NOT NULL,
	`agent` text,
	`model` text,
	`attempt` integer,
	`started_at` text NOT NULL,
	`ended_at` text,
	`end_status` text,
	`outcome` text,
	`agent_ms` integer,
	`api_ms` integer,
	`turns` integer,
	`session_id` text,
	`input_tokens` integer,
	`output_tokens` integer,
	`cache_read_tokens` integer,
	`cache_write_tokens` integer,
	`cost_usd` real
);
--> statement-breakpoint
CREATE INDEX `runs_board` ON `runs` (`board`,`started_at`);--> statement-breakpoint
CREATE INDEX `runs_ticket` ON `runs` (`ticket`,`started_at`);--> statement-breakpoint
CREATE INDEX `runs_status` ON `runs` (`board`,`start_status`,`started_at`);--> statement-breakpoint
CREATE INDEX `runs_open` ON `runs` (`started_at`) WHERE "runs"."ended_at" IS NULL;--> statement-breakpoint
ALTER TABLE `ticket_log` ADD `hitl` text;--> statement-breakpoint
ALTER TABLE `ticket_log` ADD `run` text;--> statement-breakpoint
ALTER TABLE `ticket_log` ADD `role` text;--> statement-breakpoint
CREATE INDEX `ticket_log_hitl` ON `ticket_log` (`board`,`hitl`,`at`);--> statement-breakpoint
CREATE INDEX `ticket_log_run` ON `ticket_log` (`run`);