CREATE TABLE "rejected_suggestions" (
	"server_id" text NOT NULL,
	"key" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "rejected_suggestions_server_id_key_pk" PRIMARY KEY("server_id","key")
);
--> statement-breakpoint
ALTER TABLE "tools" ADD COLUMN "suggestion_kind" text;--> statement-breakpoint
ALTER TABLE "rejected_suggestions" ADD CONSTRAINT "rejected_suggestions_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;