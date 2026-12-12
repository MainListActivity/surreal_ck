export function normalizeProtectedEmails(emails: readonly string[] | undefined): ReadonlySet<string> {
  return new Set((emails ?? []).map((email) => email.trim().toLowerCase()).filter(Boolean));
}

export function isProtectedFixtureEmail(email: unknown, protectedEmails: ReadonlySet<string>): boolean {
  return typeof email === "string" && protectedEmails.has(email.trim().toLowerCase());
}

export class ProtectedFixtureError extends Error {
  readonly code = "protected_fixture";

  constructor() {
    super("该主体属于受保护夹具；如确需销毁，必须显式 force");
    this.name = "ProtectedFixtureError";
  }
}
