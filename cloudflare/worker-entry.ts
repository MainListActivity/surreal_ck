import { WorkerEntrypoint } from "cloudflare:workers";
import proxy from "./edge-proxy";
import { forwardPrivateTestKitLogin, type TestKitAuthorityEnv } from "./test-kit-login-authority";

// Not registered as a route (including workers.dev). ma-auth can invoke it
// only via a separately named service binding explicitly approved for test-kit.
export class TestKitLoginAuthority extends WorkerEntrypoint<TestKitAuthorityEnv> {
  fetch(request: Request): Promise<Response> {
    return forwardPrivateTestKitLogin(request, this.env);
  }
}

export default proxy;
