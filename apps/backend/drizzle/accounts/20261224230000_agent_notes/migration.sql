-- the notes an agent sends its owner, until the hub takes them
CREATE TABLE `agent_notes` (
	`id` text PRIMARY KEY,
	`thread` text NOT NULL,
	`title` text NOT NULL,
	`text` text NOT NULL,
	`urgent` integer NOT NULL,
	`quiet` integer NOT NULL,
	`link` text NOT NULL,
	`created_ms` integer NOT NULL,
	`outcome` text
);
--> statement-breakpoint
CREATE INDEX `agent_notes_created` ON `agent_notes` (`created_ms`);
