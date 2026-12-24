-- the T3 chat that set a watch up, apart from the watch's own chat, which opens once there is something to decide
ALTER TABLE `watches` ADD `setup` text DEFAULT '' NOT NULL;
