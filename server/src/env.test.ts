import { describe, expect, test } from "bun:test";
import { loadEnv } from "./env";

const requiredEnv = {
  SURREAL_URL: "ws://localhost:8000/rpc",
  SURREAL_ROOT_USER: "root",
  SURREAL_ROOT_PASS: "root",
  OIDC_ISSUER: "https://idp.example.test",
  OIDC_JWKS_URL: "https://idp.example.test/jwks.json",
  OIDC_AUDIENCE: "surreal-ck",
  IDP_HOOK_SECRET: "test-hook-secret",
};

test("托管工作区清理默认演练，必须显式启用删除", () => {
  expect(loadEnv(requiredEnv).LEGAL_RETENTION_MODE).toBe("dry-run");
  expect(loadEnv({ ...requiredEnv, LEGAL_RETENTION_MODE: "enforce" }).LEGAL_RETENTION_MODE).toBe("enforce");
});

describe("loadEnv protected test fixtures", () => {
  test("逗号分隔解析并裁剪空白；缺省与空串为未配置", () => {
    expect(loadEnv(requiredEnv).TEST_KIT_PROTECTED_EMAILS).toBeUndefined();
    expect(loadEnv({ ...requiredEnv, TEST_KIT_PROTECTED_EMAILS: "" }).TEST_KIT_PROTECTED_EMAILS).toBeUndefined();
    expect(loadEnv({
      ...requiredEnv,
      TEST_KIT_PROTECTED_EMAILS: " qa-synth-monitor@qa.maplayer.top ,other@qa.maplayer.top ",
    }).TEST_KIT_PROTECTED_EMAILS).toEqual(["qa-synth-monitor@qa.maplayer.top", "other@qa.maplayer.top"]);
  });
});


describe("loadEnv Paddle Billing", () => {
  const sandbox = {
    PADDLE_ENVIRONMENT: "sandbox",
    PADDLE_API_KEY: "pdl_sdbx_apikey_fixture",
    PADDLE_WEBHOOK_SECRET: "fixture-webhook-secret",
  };

  test("缺省和 compose 注入的空串都能启动", () => {
    expect(loadEnv(requiredEnv).PADDLE_ENVIRONMENT).toBeUndefined();
    const loaded = loadEnv({
      ...requiredEnv,
      PADDLE_ENVIRONMENT: "",
      PADDLE_API_KEY: "",
      PADDLE_WEBHOOK_SECRET: "",
    });
    expect(loaded.PADDLE_ENVIRONMENT).toBeUndefined();
    expect(loaded.PADDLE_API_KEY).toBeUndefined();
    expect(loaded.PADDLE_WEBHOOK_SECRET).toBeUndefined();
  });

  test("接受匹配的沙箱与正式环境凭据", () => {
    expect(loadEnv({ ...requiredEnv, ...sandbox })).toMatchObject(sandbox);
    expect(loadEnv({
      ...requiredEnv,
      ...sandbox,
      PADDLE_ENVIRONMENT: "production",
      PADDLE_API_KEY: "pdl_live_apikey_fixture",
    }).PADDLE_ENVIRONMENT).toBe("production");
  });

  test("正式自动开通默认关闭，显式开启时需要公司告警出口", () => {
    const live = { ...requiredEnv, ...sandbox, PADDLE_ENVIRONMENT: "production", PADDLE_API_KEY: "pdl_live_apikey_fixture" };
    expect(loadEnv(live).PADDLE_LIVE_AUTO_PROVISION).toBe("off");
    expect(loadEnv({ ...live, PADDLE_LIVE_AUTO_PROVISION: "off" }).PADDLE_LIVE_AUTO_PROVISION).toBe("off");
    expect(loadEnv({ ...live, PADDLE_LIVE_AUTO_PROVISION: "" }).PADDLE_LIVE_AUTO_PROVISION).toBe("off");
    expect(loadEnv({
      ...live, PADDLE_LIVE_AUTO_PROVISION: "on",
      OPS_ALERT_COMPANY_URL: "https://company.example.test", OPS_ALERT_COMPANY_KEY: "fixture-writer-key",
    }).PADDLE_LIVE_AUTO_PROVISION).toBe("on");
    expect(loadEnv({ ...requiredEnv, ...sandbox, PADDLE_LIVE_AUTO_PROVISION: "on" }).PADDLE_LIVE_AUTO_PROVISION).toBe("on");
    const exitCode = process.exitCode ?? 0;
    try {
      expect(() => loadEnv({ ...live, PADDLE_LIVE_AUTO_PROVISION: "on" })).toThrow();
      for (const value of ["yes", "true", "1", " on", "UNSET"]) {
        expect(() => loadEnv({ ...live, PADDLE_LIVE_AUTO_PROVISION: value })).toThrow();
      }
    } finally {
      process.exitCode = exitCode;
    }
  });

  test("拒绝无效环境、环境与 API key 不一致及配置缺项", () => {
    const exitCode = process.exitCode ?? 0;
    try {
      for (const invalid of [
        { PADDLE_ENVIRONMENT: "live" },
        { PADDLE_ENVIRONMENT: "production" },
        { PADDLE_API_KEY: "pdl_live_apikey_fixture" },
        { PADDLE_WEBHOOK_SECRET: "" },
        { PADDLE_API_KEY: "" },
        { PADDLE_ENVIRONMENT: "" },
      ]) {
        expect(() => loadEnv({ ...requiredEnv, ...sandbox, ...invalid })).toThrow();
      }
    } finally {
      process.exitCode = exitCode;
    }
  });
});

describe("loadEnv meeting ICE", () => {
  test("启动不要求 TURN 配置，签发默认不超过十分钟", () => {
    const loaded = loadEnv({ ...requiredEnv, TURN_SHARED_SECRET: "" });
    expect(loaded.TURN_SHARED_SECRET).toBeUndefined();
    expect(loaded.TURN_URLS).toEqual([]);
    expect(loaded.STUN_URLS).toEqual([]);
    expect(loaded.TURN_CREDENTIAL_TTL_SECONDS).toBe(600);
  });

  test("解析逗号分隔的服务器，接受 900 秒上限", () => {
    const loaded = loadEnv({
      ...requiredEnv,
      TURN_SHARED_SECRET: "fixture-turn-secret",
      TURN_URLS: " turn:turn.example.test:3478?transport=udp, turns:turn.example.test:5349 ",
      STUN_URLS: "stun:turn.example.test:3478",
      TURN_CREDENTIAL_TTL_SECONDS: "900",
    });
    expect(loaded.TURN_URLS).toEqual(["turn:turn.example.test:3478?transport=udp", "turns:turn.example.test:5349"]);
    expect(loaded.STUN_URLS).toEqual(["stun:turn.example.test:3478"]);
    expect(loaded.TURN_CREDENTIAL_TTL_SECONDS).toBe(900);
  });

  test("拒绝超过 900 秒的 TTL 及错误协议", () => {
    const exitCodeBefore = process.exitCode;
    try {
      expect(() => loadEnv({ ...requiredEnv, TURN_CREDENTIAL_TTL_SECONDS: "901" })).toThrow();
      expect(() => loadEnv({ ...requiredEnv, TURN_URLS: "stun:turn.example.test" })).toThrow();
      expect(() => loadEnv({ ...requiredEnv, STUN_URLS: "https://turn.example.test" })).toThrow();
    } finally {
      process.exitCode = exitCodeBefore ?? 0;
    }
  });
});

describe("loadEnv template pack selection", () => {
  test("未配置模板包时返回空选择", () => {
    expect(loadEnv(requiredEnv).WORKSPACE_TEMPLATE_PACKS).toEqual([]);
  });

  test("按配置顺序解析并去重模板包名", () => {
    expect(
      loadEnv({
        ...requiredEnv,
        WORKSPACE_TEMPLATE_PACKS: " claims-demo, test-pack,claims-demo,  ",
      }).WORKSPACE_TEMPLATE_PACKS,
    ).toEqual(["claims-demo", "test-pack"]);
  });

  test("读取平台运营 bootstrap 配置但不隐式填充权限", () => {
    const loaded = loadEnv({
      ...requiredEnv,
      PLATFORM_OPERATOR_SUBJECTS: "user-1",
      PLATFORM_OPERATOR_CAPABILITIES: "content.read,content.submit",
      PLATFORM_OPERATOR_DISPLAY_NAME: "Content Ops",
      PLATFORM_OPERATOR_GRANTOR_SUBJECT: "deploy-admin",
    });

    expect(loaded.PLATFORM_OPERATOR_SUBJECTS).toBe("user-1");
    expect(loaded.PLATFORM_OPERATOR_CAPABILITIES).toBe("content.read,content.submit");
    expect(loaded.PLATFORM_OPERATOR_DISPLAY_NAME).toBe("Content Ops");
    expect(loaded.PLATFORM_OPERATOR_GRANTOR_SUBJECT).toBe("deploy-admin");
  });

  test("债权人门户 pepper 与附件键均为可选", () => {
    const loaded = loadEnv({
      ...requiredEnv,
      CLAIMS_PORTAL_TOKEN_PEPPER: "x".repeat(32),
      CLAIMS_ATTACHMENT_ACCOUNT_ID: "acc",
      CLAIMS_ATTACHMENT_ACCESS_KEY_ID: "key",
      CLAIMS_ATTACHMENT_SECRET_ACCESS_KEY: "secret",
      CLAIMS_ATTACHMENT_BUCKET: "bucket",
      CLAIMS_ATTACHMENT_ENDPOINT: "https://r2.example",
    });
    expect(loaded.CLAIMS_PORTAL_TOKEN_PEPPER).toBe("x".repeat(32));
    expect(loaded.CLAIMS_ATTACHMENT_BUCKET).toBe("bucket");
    expect(loadEnv(requiredEnv).CLAIMS_PORTAL_TOKEN_PEPPER).toBeUndefined();
  });

  test("TYPESAFE_API_KEY：缺省、空串与 UNSET 哨兵均按未配置处理，普通非空值原样保留", () => {
    expect(loadEnv(requiredEnv).TYPESAFE_API_KEY).toBeUndefined();
    expect(loadEnv({ ...requiredEnv, TYPESAFE_API_KEY: "" }).TYPESAFE_API_KEY).toBeUndefined();
    expect(loadEnv({ ...requiredEnv, TYPESAFE_API_KEY: "UNSET" }).TYPESAFE_API_KEY).toBeUndefined();
    expect(loadEnv({ ...requiredEnv, TYPESAFE_API_KEY: "unset" }).TYPESAFE_API_KEY).toBe("unset");
    expect(loadEnv({ ...requiredEnv, TYPESAFE_API_KEY: "real-key" }).TYPESAFE_API_KEY).toBe("real-key");
  });

  test("Mastra 遥测缺省关闭（MASTRA_TELEMETRY_DISABLED=1），只有显式 0 才放行，其他值拒绝", () => {
    expect(loadEnv(requiredEnv).MASTRA_TELEMETRY_DISABLED).toBe("1");
    expect(loadEnv({ ...requiredEnv, MASTRA_TELEMETRY_DISABLED: "0" }).MASTRA_TELEMETRY_DISABLED).toBe("0");
    // loadEnv 校验失败会把 process.exitCode 置 1 并抛错；恢复它，避免污染测试进程的退出码。
    // bun 里把 exitCode 置回 undefined 不能清零，必须给数值 0（真实失败仍由 bun 的失败计数置 1）。
    const exitCodeBefore = process.exitCode;
    try {
      expect(() => loadEnv({ ...requiredEnv, MASTRA_TELEMETRY_DISABLED: "true" })).toThrow();
    } finally {
      process.exitCode = exitCodeBefore ?? 0;
    }
  });
});

describe("loadEnv funnel hash key", () => {
  test("未配置时为 undefined（聚合任务只重算不写入）", () => {
    expect(loadEnv(requiredEnv).FUNNEL_HASH_KEY).toBeUndefined();
  });

  test("空串等价未配置：docker-compose 注入 FUNNEL_HASH_KEY= 不导致启动失败", () => {
    expect(loadEnv({ ...requiredEnv, FUNNEL_HASH_KEY: "" }).FUNNEL_HASH_KEY).toBeUndefined();
  });

  test("≥16 字符的密钥原样保留", () => {
    const key = "0123456789abcdef";
    expect(loadEnv({ ...requiredEnv, FUNNEL_HASH_KEY: key }).FUNNEL_HASH_KEY).toBe(key);
  });

  test("过短的密钥仍被拒绝", () => {
    // loadEnv 失败时会把 process.exitCode 置 1。Bun 里把 exitCode 赋回 undefined
    // 不会清除已设的 1（实测仍以 1 退出），必须显式还原为 0，否则整轮测试全绿
    // 也会以 exit 1 结束（CI Quality gate 回归）。
    const previousExitCode = process.exitCode ?? 0;
    try {
      expect(() => loadEnv({ ...requiredEnv, FUNNEL_HASH_KEY: "too-short" })).toThrow();
    } finally {
      process.exitCode = previousExitCode;
    }
  });
});
