// QA 验收运行时配置。凭证只从环境变量读取，绝不写进仓库、日志或截图。
export interface QaEnv {
  baseUrl: string;
  email: string | undefined;
  password: string | undefined;
  workspaceSlug: string | undefined;
  writeEnabled: boolean;
  fixtureMode: boolean;
}

export function qaEnv(): QaEnv {
  return {
    baseUrl: (process.env.QA_BASE_URL ?? "https://l.maplayer.top").replace(/\/+$/, ""),
    email: process.env.QA_LOGIN_EMAIL,
    password: process.env.QA_LOGIN_PASSWORD,
    workspaceSlug: process.env.QA_WORKSPACE_SLUG,
    writeEnabled: process.env.QA_ENABLE_WRITE === "1",
    fixtureMode: process.env.QA_FIXTURE === "1",
  };
}

export function hasLoginCredentials(env: QaEnv): boolean {
  return Boolean(env.email && env.password);
}

export function requireWriteEnabled(env: QaEnv): void {
  if (!env.writeEnabled) {
    throw new Error("WRITE_DISABLED");
  }
}
