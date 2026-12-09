CREATE TABLE "server_files" (
	"id" text PRIMARY KEY NOT NULL,
	"server_id" text NOT NULL,
	"path" text NOT NULL,
	"content" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "server_files_server_path_unique" UNIQUE("server_id","path")
);
--> statement-breakpoint
ALTER TABLE "server_files" ADD CONSTRAINT "server_files_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;