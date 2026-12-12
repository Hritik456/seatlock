-- Runs once, when the MySQL volume is first created. Flyway creates the tables.
CREATE DATABASE IF NOT EXISTS seatlock;             -- main
CREATE DATABASE IF NOT EXISTS seatlock_test;        -- integration tests
CREATE DATABASE IF NOT EXISTS seatlock_naive;       -- the "before" demo, stays on V1
CREATE DATABASE IF NOT EXISTS seatlock_naive_test;  -- tests that need V1 (a planted double booking)

GRANT ALL PRIVILEGES ON `seatlock%`.* TO 'seatlock'@'%';
