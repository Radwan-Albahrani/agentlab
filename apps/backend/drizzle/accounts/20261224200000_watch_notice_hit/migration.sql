-- the problem a notice is about, which decides where the owner's reply to it goes on ('' for the watch as a whole)
ALTER TABLE `watch_notices` ADD `hit` text DEFAULT '' NOT NULL;
