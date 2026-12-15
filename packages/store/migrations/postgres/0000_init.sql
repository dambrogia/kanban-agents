CREATE TABLE "attachments" (
	"ticket" text COLLATE "C" NOT NULL,
	"name" text COLLATE "C" NOT NULL,
	"bytes" "bytea" NOT NULL,
	"size" integer NOT NULL,
	"sha256" text COLLATE "C" NOT NULL,
	"is_text" boolean NOT NULL,
	"updated_at" text COLLATE "C" NOT NULL,
	CONSTRAINT "attachments_ticket_name_pk" PRIMARY KEY("ticket","name")
);
--> statement-breakpoint
CREATE TABLE "blockers" (
	"ticket" text COLLATE "C" NOT NULL,
	"position" integer NOT NULL,
	"blocking_ticket" text COLLATE "C",
	"reason" text COLLATE "C",
	"at" text COLLATE "C" NOT NULL,
	CONSTRAINT "blockers_ticket_position_pk" PRIMARY KEY("ticket","position")
);
--> statement-breakpoint
CREATE TABLE "board_counters" (
	"prefix" text COLLATE "C" PRIMARY KEY NOT NULL,
	"last" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "config_versions" (
	"version" integer PRIMARY KEY NOT NULL,
	"config" json NOT NULL,
	"applied_by" text COLLATE "C" NOT NULL,
	"applied_at" text COLLATE "C" NOT NULL
);
--> statement-breakpoint
CREATE TABLE "leases" (
	"name" text COLLATE "C" PRIMARY KEY NOT NULL,
	"holder" text COLLATE "C" NOT NULL,
	"until" text COLLATE "C" NOT NULL
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "outbox_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"key" text COLLATE "C" NOT NULL,
	"level" text COLLATE "C" NOT NULL,
	"message" text COLLATE "C" NOT NULL,
	"ticket" text COLLATE "C",
	"created_at" text COLLATE "C" NOT NULL,
	"delivered" json NOT NULL,
	"failed" json NOT NULL,
	"once" boolean NOT NULL,
	"attempts" integer NOT NULL,
	"next_attempt_at" text COLLATE "C" NOT NULL,
	"last_error" text COLLATE "C",
	"done_at" text COLLATE "C"
);
--> statement-breakpoint
CREATE TABLE "ticket_log" (
	"seq" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ticket_log_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"ticket" text COLLATE "C" NOT NULL,
	"board" text COLLATE "C" NOT NULL,
	"at" text COLLATE "C" NOT NULL,
	"type" text COLLATE "C" NOT NULL,
	"entry" json NOT NULL,
	"activity" json
);
--> statement-breakpoint
CREATE TABLE "ticket_tags" (
	"ticket" text COLLATE "C" NOT NULL,
	"name" text COLLATE "C" NOT NULL,
	"value" text COLLATE "C" NOT NULL,
	CONSTRAINT "ticket_tags_ticket_name_pk" PRIMARY KEY("ticket","name")
);
--> statement-breakpoint
CREATE TABLE "tickets" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"board" text COLLATE "C" NOT NULL,
	"title" text COLLATE "C" NOT NULL,
	"status" text COLLATE "C" NOT NULL,
	"priority" integer NOT NULL,
	"assignees" json NOT NULL,
	"taken_at" text COLLATE "C",
	"wait_until" text COLLATE "C",
	"hold" json,
	"pending_move" json,
	"visits" json NOT NULL,
	"version" integer NOT NULL,
	"created_by" text COLLATE "C",
	"created_by_token" text COLLATE "C",
	"created_at" text COLLATE "C" NOT NULL,
	"updated_at" text COLLATE "C" NOT NULL,
	"archived_at" text COLLATE "C",
	"content" text COLLATE "C" NOT NULL,
	"search" "tsvector"
);
--> statement-breakpoint
CREATE TABLE "tokens" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"name" text COLLATE "C" NOT NULL,
	"role" text COLLATE "C" NOT NULL,
	"secret_hash" text COLLATE "C" NOT NULL,
	"scope" json,
	"created_by" text COLLATE "C",
	"created_at" text COLLATE "C" NOT NULL,
	"expires_at" text COLLATE "C",
	"revoked_at" text COLLATE "C",
	"last_seen_at" text COLLATE "C",
	CONSTRAINT "tokens_secret_hash_unique" UNIQUE("secret_hash")
);
--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_ticket_tickets_id_fk" FOREIGN KEY ("ticket") REFERENCES "tickets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "blockers" ADD CONSTRAINT "blockers_ticket_tickets_id_fk" FOREIGN KEY ("ticket") REFERENCES "tickets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_log" ADD CONSTRAINT "ticket_log_ticket_tickets_id_fk" FOREIGN KEY ("ticket") REFERENCES "tickets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_tags" ADD CONSTRAINT "ticket_tags_ticket_tickets_id_fk" FOREIGN KEY ("ticket") REFERENCES "tickets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "blockers_blocking" ON "blockers" USING btree ("blocking_ticket");--> statement-breakpoint
CREATE INDEX "outbox_key" ON "outbox" USING btree ("key","created_at");--> statement-breakpoint
CREATE INDEX "outbox_due" ON "outbox" USING btree ("done_at","next_attempt_at");--> statement-breakpoint
CREATE INDEX "ticket_log_ticket" ON "ticket_log" USING btree ("ticket","seq");--> statement-breakpoint
CREATE INDEX "ticket_log_board" ON "ticket_log" USING btree ("board","at");--> statement-breakpoint
CREATE INDEX "ticket_tags_value" ON "ticket_tags" USING btree ("name","value");--> statement-breakpoint
CREATE INDEX "tickets_board" ON "tickets" USING btree ("board","archived_at");--> statement-breakpoint
CREATE INDEX "tickets_open" ON "tickets" USING btree ("board") WHERE "tickets"."archived_at" IS NULL;--> statement-breakpoint
CREATE INDEX "tickets_search" ON "tickets" USING gin ("search");