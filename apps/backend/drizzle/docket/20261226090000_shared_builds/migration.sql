CREATE TABLE `builds` (
	`owner` text NOT NULL,
	`repo` text NOT NULL,
	`key` text NOT NULL,
	`file` text NOT NULL,
	`name` text NOT NULL,
	`size` integer NOT NULL,
	`sha256` text NOT NULL,
	`agent` text NOT NULL,
	`note` text NOT NULL,
	`made_ms` integer NOT NULL,
	`used_ms` integer NOT NULL,
	CONSTRAINT `builds_pk` PRIMARY KEY(`owner`, `repo`, `key`)
);
--> statement-breakpoint
CREATE INDEX `builds_repo_key` ON `builds` (`repo`,`key`);
--> statement-breakpoint
CREATE INDEX `builds_used` ON `builds` (`used_ms`);
--> statement-breakpoint
CREATE TABLE `build_claims` (
	`owner` text NOT NULL,
	`repo` text NOT NULL,
	`key` text NOT NULL,
	`agent` text NOT NULL,
	`holder` text NOT NULL,
	`since_ms` integer NOT NULL,
	CONSTRAINT `build_claims_pk` PRIMARY KEY(`owner`, `repo`, `key`)
);
--> statement-breakpoint
CREATE INDEX `build_claims_repo_key` ON `build_claims` (`repo`,`key`);
