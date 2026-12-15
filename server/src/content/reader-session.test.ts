import { expect, test } from "bun:test";
import { env, overrideEnv } from "../env";
import { closeContentProjectionSession, initContentProjectionSession } from "./reader-session";

test("the readiness-only origin signs in with the provisioned credential without root writes", async () => {
  const previous = env.CONTENT_PUBLISHER_SECRET;
  overrideEnv({ CONTENT_PUBLISHER_SECRET: crypto.randomUUID() });
  const provisioned: unknown[] = [];
  const signedIn: unknown[] = [];
  const db = {
    connect: async () => {},
    signin: (async (input: { variables: { pass: string } }) => {
      signedIn.push(input.variables.pass);
      return { access: "test", refresh: undefined };
    }) as ReturnType<NonNullable<Parameters<typeof initContentProjectionSession>[1]>["createServerSurreal"]>["signin"],
    query: () => { throw new Error("unexpected projection query"); },
    close: async () => {},
  };
  const deps: NonNullable<Parameters<typeof initContentProjectionSession>[1]> = {
    createServerSurreal: () => db,
    async getRootDatabaseSession() {
      return {
        async query(_sql: string, bindings: { pass: string }) {
          provisioned.push(bindings.pass);
        },
      };
    },
  };
  try {
    await initContentProjectionSession({}, deps);
    await closeContentProjectionSession();
    await initContentProjectionSession({ readinessOnly: true }, deps);
    expect(provisioned).toHaveLength(1);
    expect(typeof provisioned[0]).toBe("string");
    expect(provisioned[0] === env.CONTENT_PUBLISHER_SECRET).toBe(false);
    expect(signedIn).toEqual([provisioned[0], provisioned[0]]);
  } finally {
    await closeContentProjectionSession();
    overrideEnv({ CONTENT_PUBLISHER_SECRET: previous });
  }
});
