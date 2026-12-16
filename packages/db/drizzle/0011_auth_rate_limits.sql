CREATE TABLE "auth_login_attempts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"email" "citext" NOT NULL,
	"ip" text,
	"attempted_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "auth_login_attempts_email_attempted_idx" ON "auth_login_attempts" USING btree ("email","attempted_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "auth_login_attempts_ip_attempted_idx" ON "auth_login_attempts" USING btree ("ip","attempted_at" DESC NULLS LAST);