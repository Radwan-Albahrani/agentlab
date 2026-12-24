-- a watch notice in the owner's own chat: its words with what broke in them, '' when they are the same
ALTER TABLE `watch_notices` ADD `owner` text DEFAULT '' NOT NULL;
