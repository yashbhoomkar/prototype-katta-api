CREATE TYPE "public"."feedback_kind" AS ENUM('mistake', 'unclear', 'helpful');--> statement-breakpoint
CREATE TABLE "lesson_feedback" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "lesson_feedback_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"lesson_id" integer NOT NULL,
	"kind" "feedback_kind" NOT NULL,
	"message" text,
	"heading_id" text,
	"ip_hash" text NOT NULL,
	"day" date DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lesson_feedback_message_length" CHECK (char_length("lesson_feedback"."message") <= 1000),
	CONSTRAINT "lesson_feedback_heading_length" CHECK (char_length("lesson_feedback"."heading_id") <= 100)
);
--> statement-breakpoint
ALTER TABLE "lesson_feedback" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "lessons" ADD COLUMN "search_vector" "tsvector" GENERATED ALWAYS AS (setweight(to_tsvector('english', coalesce(title, '')), 'A') || setweight(to_tsvector('english', coalesce(summary, '')), 'B') || setweight(to_tsvector('english', case when is_free then left(coalesce(body_md, ''), 200000) else '' end), 'C')) STORED NOT NULL;--> statement-breakpoint
ALTER TABLE "lesson_feedback" ADD CONSTRAINT "lesson_feedback_lesson_id_lessons_id_fk" FOREIGN KEY ("lesson_id") REFERENCES "public"."lessons"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "lesson_feedback_created" ON "lesson_feedback" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "lesson_feedback_lesson" ON "lesson_feedback" USING btree ("lesson_id");--> statement-breakpoint
CREATE UNIQUE INDEX "lesson_feedback_one_vote_a_day" ON "lesson_feedback" USING btree ("lesson_id","ip_hash","day") WHERE "lesson_feedback"."kind" = 'helpful';--> statement-breakpoint
CREATE INDEX "lessons_search" ON "lessons" USING gin ("search_vector");