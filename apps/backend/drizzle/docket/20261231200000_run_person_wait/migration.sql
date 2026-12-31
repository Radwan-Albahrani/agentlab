-- `person` as a wait the run_view check allows: an approved run whose failing checks wait for someone
-- (SQLite rebuilds a table for that)
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_run_view` (
	`id` text PRIMARY KEY,
	`issue_id` text NOT NULL,
	`agent` text NOT NULL,
	`companion_id` text DEFAULT '' NOT NULL,
	`attempt` integer NOT NULL,
	`stage` text NOT NULL,
	`detail` text DEFAULT '' NOT NULL,
	`picked` text DEFAULT '' NOT NULL,
	`pr_repo` text DEFAULT '' NOT NULL,
	`pr_number` integer DEFAULT 0 NOT NULL,
	`pr_url` text DEFAULT '' NOT NULL,
	`no_pr` integer DEFAULT false NOT NULL,
	`result` text DEFAULT '' NOT NULL,
	`done_when` text DEFAULT '[]' NOT NULL,
	`ask_kind` text DEFAULT '' NOT NULL,
	`ask_text` text DEFAULT '' NOT NULL,
	`ask_ms` integer DEFAULT 0 NOT NULL,
	`halt_state` text DEFAULT '' NOT NULL,
	`halt_why` text DEFAULT '' NOT NULL,
	`halt_ms` integer DEFAULT 0 NOT NULL,
	`wait_kind` text DEFAULT '' NOT NULL,
	`wait_until_ms` integer DEFAULT 0 NOT NULL,
	`wait_ahead` integer DEFAULT 0 NOT NULL,
	`wait_review` text,
	`resume_to` text DEFAULT '' NOT NULL,
	`stop_cause` text DEFAULT '' NOT NULL,
	`stop_by` text DEFAULT '' NOT NULL,
	`seq` integer DEFAULT 0 NOT NULL,
	`merge_at_ms` integer DEFAULT 0 NOT NULL,
	`dismissed` integer DEFAULT false NOT NULL,
	`started_ms` integer NOT NULL,
	`updated_ms` integer NOT NULL,
	CONSTRAINT `fk_run_view_issue_id_issues_id_fk` FOREIGN KEY (`issue_id`) REFERENCES `issues`(`id`) ON DELETE CASCADE,
	CONSTRAINT "run_view_stage" CHECK("stage" in ('queued', 'planning', 'plan_ok', 'working', 'pr_open', 'reviewing', 'fixing', 'merge_ok', 'merging', 'finishing', 'merged', 'done', 'blocked', 'stopping', 'stopped', 'failed')),
	CONSTRAINT "run_view_ask_kind" CHECK("ask_kind" in ('', 'plan', 'merge', 'start', 'stop', 'question', 'stalled')),
	CONSTRAINT "run_view_halt_state" CHECK("halt_state" in ('', 'requesting', 'confirming', 'halted', 'stuck')),
	CONSTRAINT "run_view_wait_kind" CHECK("wait_kind" in ('', 'usage', 'slot', 'agent', 'review', 'person')),
	CONSTRAINT "run_view_resume_to" CHECK("resume_to" in ('', 'plan', 'work', 'review')),
	CONSTRAINT "run_view_stop_cause" CHECK("stop_cause" in ('', 'person', 'docket', 'limit', 'failed', 'agentlab'))
);
--> statement-breakpoint
INSERT INTO `__new_run_view`(`id`, `issue_id`, `agent`, `companion_id`, `attempt`, `stage`, `detail`, `picked`, `pr_repo`, `pr_number`, `pr_url`, `no_pr`, `result`, `done_when`, `ask_kind`, `ask_text`, `ask_ms`, `halt_state`, `halt_why`, `halt_ms`, `wait_kind`, `wait_until_ms`, `wait_ahead`, `wait_review`, `resume_to`, `stop_cause`, `stop_by`, `seq`, `merge_at_ms`, `dismissed`, `started_ms`, `updated_ms`) SELECT `id`, `issue_id`, `agent`, `companion_id`, `attempt`, `stage`, `detail`, `picked`, `pr_repo`, `pr_number`, `pr_url`, `no_pr`, `result`, `done_when`, `ask_kind`, `ask_text`, `ask_ms`, `halt_state`, `halt_why`, `halt_ms`, `wait_kind`, `wait_until_ms`, `wait_ahead`, `wait_review`, `resume_to`, `stop_cause`, `stop_by`, `seq`, `merge_at_ms`, `dismissed`, `started_ms`, `updated_ms` FROM `run_view`;--> statement-breakpoint
DROP TABLE `run_view`;--> statement-breakpoint
ALTER TABLE `__new_run_view` RENAME TO `run_view`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `run_view_issue` ON `run_view` (`issue_id`,`started_ms`);--> statement-breakpoint
CREATE INDEX `run_view_agent` ON `run_view` (`agent`,`stage`);
