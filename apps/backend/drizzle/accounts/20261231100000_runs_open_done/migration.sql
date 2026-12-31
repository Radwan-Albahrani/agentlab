-- a run that ended without a pull request is over like a merged one
DROP INDEX `runs_open`;--> statement-breakpoint
CREATE INDEX `runs_open` ON `runs` (`stage`) WHERE stage not in ('merged', 'done', 'stopped', 'failed');
