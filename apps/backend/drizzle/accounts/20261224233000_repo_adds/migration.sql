-- the repositories the owner asked to add, and what became of each
CREATE TABLE `repo_adds` (
	`repo` text PRIMARY KEY,
	`state` text NOT NULL,
	`why` text DEFAULT '' NOT NULL,
	`at_ms` integer NOT NULL
);
