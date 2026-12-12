-- Consumption report downloads reuse the PIC report job queue (utils/picReportJobs.js).
-- Appending an ENUM value at the end is an instant, metadata-only change in MySQL 8.
-- Run BEFORE deploying the code that creates 'consumption' jobs.
ALTER TABLE pic_report_jobs
  MODIFY report_type ENUM('operator_size', 'pm_in_production', 'consumption') NOT NULL;
