// Synthetic transports only. App bootstrap, switcher, workspace store and panel are real.
const signal = (name: string, stop?: AbortSignal) => new Promise<void>((ok, fail) => {
  const done = () => { stop?.removeEventListener("abort", abort); ok(); };
  const abort = () => {
    window.removeEventListener(name, done);
    fail(new DOMException("Fixture connection retired", "AbortError"));
  };
  if (stop?.aborted) { abort(); return; }
  window.addEventListener(name, done, {once:true});
  stop?.addEventListener("abort", abort, {once:true});
});
const rows = ["alpha", "beta"].map(slug => ({slug, name: slug.toUpperCase(), dbName: "ws_"+slug, role:"admin", lastSelectedAt:null}));
const ticket = (slug:string) => "fixture."+btoa(JSON.stringify({db:"ws_"+slug, ac:"admin", RL:["Owner"]}))+".fixture";
let token = ticket("alpha");
export const isAuthenticated = () => true, requireAuthenticatedRoute = () => true, logout = async () => {};
// This fixture never renews tickets; production provider gates are covered by the renewal tests.
export const configureRenewalCapture = () => {}, invalidateRenewal = () => {};
export const refresh = async () => token, getToken = () => token;
export const freshSessionToken = getToken;
export const snapshotKey = "fixture.books";
export const hasBooks = () => false;
export function clearBooks() { sessionStorage.removeItem(snapshotKey); }
// The shared invitation notice reads account verification; this fixture is already verified.
export const parseUserFromToken = () => ({ subject: "local-panel-fixture", emailVerified: true });
export const storeAccessToken = (value:string) => token = value;
export const getUserClaims = async () => ({}), loadCurrentUser = async () => null;
let lists = 0, dials = 0;
export const api = {api:{session:{
  workspaces:{$get:async () => {
    if (++lists === 2) { document.body.dataset.list = "waiting"; await signal("finish-list"); }
    const mode = document.body.dataset.listMode;
    if (lists === 2 && mode === "failure") throw new Error("fixture list unavailable");
    const workspaces = mode === "single" ? rows.slice(0, 1) : mode === "empty" ? [] : rows;
    return Response.json({workspaces,canCreate:false});
  }},
  "workspace-membership":{$get:async () => Response.json({state:"unknown"})},
  "switch-workspace":{$post:async ({json}:{json:{workspaceSlug:string}}) => Response.json({accessToken:ticket(json.workspaceSlug)})},
}}};
// Same synthetic wait/counter, now behind the typed list call site.
export const readWorkspaceList = async () => (await api.api.session.workspaces.$get()).json();
function socket(rawToken:string) {
  const events = new EventTarget();
  const fixtureEvents = new Map<string, EventListener>();
  let retired = false;
  const conn = {status:"connected",
    isAuthenticatedWith:(value:string) => conn.status === "connected" && value === rawToken,
    subscribe:(name:string, cb:EventListener) => { events.addEventListener(name, cb); return () => events.removeEventListener(name, cb); },
    query:async () => [{hosted:false}], liveTable:async () => () => {},
    async close() {
      if (retired) return true as const;
      retired = true;
      for (const [name, listener] of fixtureEvents) window.removeEventListener(name, listener);
      fixtureEvents.clear();
      conn.status = "disconnected";
      events.dispatchEvent(new Event("disconnected"));
      return true as const;
    },
  };
  for (const event of ["reconnecting", "connected", "disconnected"]) {
    const name = "fixture-" + event;
    const listener = () => {
      if (retired) return;
      conn.status = event;
      events.dispatchEvent(new Event(event));
    };
    fixtureEvents.set(name, listener);
    window.addEventListener(name, listener);
  }
  return conn;
}
let current: ReturnType<typeof socket> | undefined;
let opening: AbortController | undefined;
let generation = 0;
export const setWorkspaceWriteLocked = () => {};
export const getSurreal = () => {
  if (!current) throw new Error("Fixture connection unavailable");
  return current;
};
export const connectSurreal = async ({rawToken}:{rawToken:string}) => {
  const revision = ++generation;
  opening?.abort();
  const attempt = new AbortController();
  opening = attempt;
  try {
    if (++dials === 1) {
      document.body.dataset.handshake = "waiting";
      await signal("authenticate", attempt.signal);
    }
    if (revision !== generation || attempt.signal.aborted) throw new DOMException("Fixture connection retired", "AbortError");
    return current = socket(rawToken);
  } finally {
    if (opening === attempt) opening = undefined;
  }
};
// Mirror the real lifecycle: retire the pointer and in-flight entry first,
// then close only this fixture's synthetic connection, with no real DB access.
export const closeSurreal = async () => {
  generation++;
  opening?.abort();
  opening = undefined;
  const retiring = current;
  current = undefined;
  await retiring?.close();
};
export const OidcExpiredError = Error, editorStore = {sheets:[]}, editorUi = {}, dashboardStore = {};
// Simulate a ticket snapshot moving ahead of the existing connection without a workspace entry.
window.addEventListener("ticket-beta", () => token = ticket("beta"));
