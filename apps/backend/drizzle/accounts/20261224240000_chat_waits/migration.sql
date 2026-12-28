-- a wait is for a usage limit, a busy model or a new sign-in
ALTER TABLE `waits` ADD `why` text DEFAULT 'limit' NOT NULL;
