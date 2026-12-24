CREATE TABLE `first_day_steps` (
	`email` text NOT NULL,
	`step` text NOT NULL,
	`at_ms` integer NOT NULL,
	CONSTRAINT `first_day_steps_pk` PRIMARY KEY(`email`, `step`),
	CONSTRAINT `fk_first_day_steps_email_row_owners_email_fk` FOREIGN KEY (`email`) REFERENCES `row_owners`(`email`) ON DELETE CASCADE
);
