-- Temporary CI smoke test: intentionally incompatible migration. DO NOT MERGE.
DEFINE FIELD ci_smoke_breaking ON workbook TYPE int DEFAULT 0;
REMOVE FIELD title ON workbook;
