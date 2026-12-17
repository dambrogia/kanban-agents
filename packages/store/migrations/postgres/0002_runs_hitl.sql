CREATE TABLE "run_models" (
	"run_id" text COLLATE "C" NOT NULL,
	"model" text COLLATE "C" NOT NULL,
	"input_tokens" bigint NOT NULL,
	"output_tokens" bigint NOT NULL,
	"cache_read_tokens" bigint NOT NULL,
	"cache_write_tokens" bigint NOT NULL,
	"cost_usd" double precision NOT NULL,
	CONSTRAINT "run_models_run_id_model_pk" PRIMARY KEY("run_id","model")
);
--> statement-breakpoint
CREATE TABLE "runs" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"ticket" text COLLATE "C" NOT NULL,
	"board" text COLLATE "C" NOT NULL,
	"dispatcher" text COLLATE "C" NOT NULL,
	"holder" text COLLATE "C" NOT NULL,
	"start_status" text COLLATE "C" NOT NULL,
	"agent" text COLLATE "C",
	"model" text COLLATE "C",
	"attempt" integer,
	"started_at" text COLLATE "C" NOT NULL,
	"ended_at" text COLLATE "C",
	"end_status" text COLLATE "C",
	"outcome" text COLLATE "C",
	"agent_ms" bigint,
	"api_ms" bigint,
	"turns" integer,
	"session_id" text COLLATE "C",
	"input_tokens" bigint,
	"output_tokens" bigint,
	"cache_read_tokens" bigint,
	"cache_write_tokens" bigint,
	"cost_usd" double precision
);
--> statement-breakpoint
ALTER TABLE "ticket_log" ADD COLUMN "hitl" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "ticket_log" ADD COLUMN "run" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "ticket_log" ADD COLUMN "role" text COLLATE "C";--> statement-breakpoint
ALTER TABLE "run_models" ADD CONSTRAINT "run_models_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "run_models_model" ON "run_models" USING btree ("model","run_id");--> statement-breakpoint
CREATE INDEX "runs_board" ON "runs" USING btree ("board","started_at");--> statement-breakpoint
CREATE INDEX "runs_ticket" ON "runs" USING btree ("ticket","started_at");--> statement-breakpoint
CREATE INDEX "runs_status" ON "runs" USING btree ("board","start_status","started_at");--> statement-breakpoint
CREATE INDEX "runs_open" ON "runs" USING btree ("started_at") WHERE "runs"."ended_at" IS NULL;--> statement-breakpoint
CREATE INDEX "ticket_log_hitl" ON "ticket_log" USING btree ("board","hitl","at");--> statement-breakpoint
CREATE INDEX "ticket_log_run" ON "ticket_log" USING btree ("run");