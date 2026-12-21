/** Fixed, purpose-separated edge-to-Origin proof for the private test login hop. */
export const TEST_KIT_LOGIN_REDEEM_PATH = "/api/test-kit/login/redeem";
export const TEST_KIT_LOGIN_PROOF = "x-sck-test-kit-login-proof";
export const TEST_KIT_LOGIN_TIME = "x-sck-test-kit-login-time";
export const TEST_KIT_LOGIN_BODY_MAX = 2048;
export const TEST_KIT_LOGIN_PROOF_WINDOW_MS = 30_000;

export const testKitLoginProofMessage = (sentAt: string, body: string): string =>
  ["sck-edge-to-origin/test-kit-login:v1", "POST", TEST_KIT_LOGIN_REDEEM_PATH, sentAt, body].join("\n");
