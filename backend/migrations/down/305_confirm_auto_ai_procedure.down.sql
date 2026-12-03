-- @transaction
-- Rollback Migration 305: Drop wf.usp_AutoIssueBookingAI
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

IF OBJECT_ID('wf.usp_AutoIssueBookingAI', 'P') IS NOT NULL
BEGIN
  DROP PROCEDURE wf.usp_AutoIssueBookingAI;
END;
GO
