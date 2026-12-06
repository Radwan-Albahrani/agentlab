CREATE TABLE `watch_approvals` (
	`id` text PRIMARY KEY,
	`at` real NOT NULL
);
--> statement-breakpoint
CREATE TABLE `watch_claims` (
	`id` text PRIMARY KEY,
	`watch_id` text NOT NULL,
	`spec` text NOT NULL,
	`state` text NOT NULL,
	`context` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `watch_hits` (
	`id` text PRIMARY KEY,
	`watch_id` text NOT NULL,
	`monitor_id` text NOT NULL,
	`claim` text DEFAULT '' NOT NULL,
	`is_new` integer DEFAULT false NOT NULL,
	`group` text NOT NULL,
	`title` text NOT NULL,
	`value` real NOT NULL,
	`usual` real NOT NULL,
	`minutes` real NOT NULL,
	`total` real NOT NULL,
	`severe` integer DEFAULT false NOT NULL,
	`link` text DEFAULT '' NOT NULL,
	`evidence` text DEFAULT '[]' NOT NULL,
	`first` real NOT NULL,
	`last` real NOT NULL,
	`woken` integer DEFAULT false NOT NULL,
	`fix_state` text,
	`fix_context` text
);
--> statement-breakpoint
CREATE TABLE `watch_monitors` (
	`id` text PRIMARY KEY,
	`watch_id` text NOT NULL,
	`spec` text NOT NULL,
	`state` text NOT NULL,
	`context` text NOT NULL,
	`baseline` text,
	`last_tick` real DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `watch_notices` (
	`id` text PRIMARY KEY,
	`watch_id` text NOT NULL,
	`kind` text NOT NULL,
	`text` text NOT NULL,
	`called` text,
	`buttons` text DEFAULT '[]' NOT NULL,
	`created` real NOT NULL,
	`taken` real
);
--> statement-breakpoint
CREATE TABLE `watch_points` (
	`id` text PRIMARY KEY,
	`watch_id` text NOT NULL,
	`monitor_id` text NOT NULL,
	`from` real NOT NULL,
	`to` real NOT NULL,
	`value` real NOT NULL,
	`usual` real NOT NULL,
	`samples` real DEFAULT 0 NOT NULL,
	`verdict` text NOT NULL,
	`why` text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE TABLE `watch_repos` (
	`repo` text PRIMARY KEY,
	`config` text NOT NULL,
	`by` text NOT NULL,
	`at` real NOT NULL
);
--> statement-breakpoint
CREATE TABLE `watch_signins` (
	`server` text PRIMARY KEY,
	`state` text NOT NULL,
	`context` text NOT NULL,
	`updated` real NOT NULL
);
--> statement-breakpoint
CREATE TABLE `watch_tools` (
	`key` text PRIMARY KEY,
	`repo` text NOT NULL,
	`server` text NOT NULL,
	`tool` text NOT NULL,
	`args` text NOT NULL,
	`approval` text NOT NULL,
	`calls` text NOT NULL,
	`by` text NOT NULL,
	`at` real NOT NULL
);
--> statement-breakpoint
CREATE TABLE `watches` (
	`id` text PRIMARY KEY,
	`repo` text NOT NULL,
	`number` integer NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`url` text DEFAULT '' NOT NULL,
	`pr` text DEFAULT '{"openedAt":0,"mergedAt":0,"review":"","checks":""}' NOT NULL,
	`called` text,
	`by` text NOT NULL,
	`state` text NOT NULL,
	`context` text NOT NULL,
	`thread` text DEFAULT '' NOT NULL,
	`config` text,
	`asks` text DEFAULT '[]' NOT NULL,
	`answer` text DEFAULT '' NOT NULL,
	`no_signal` text DEFAULT '[]' NOT NULL,
	`log` text DEFAULT '[]' NOT NULL,
	`summary` text DEFAULT '' NOT NULL,
	`created` real NOT NULL,
	`updated` real NOT NULL
);
