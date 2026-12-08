import { caseExecutionErrorsZh, type CaseExecutionErrorCode } from "./i18n/case-execution-errors.zh";

export class CaseExecutionError extends Error {
  constructor(readonly code: CaseExecutionErrorCode) {
    super(caseExecutionErrorsZh[code]);
  }
}
