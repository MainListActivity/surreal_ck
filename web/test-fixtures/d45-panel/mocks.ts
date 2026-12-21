// Synthetic transports only. App bootstrap, switcher, workspace store and panel are real.
const signal = (name: string) => new Promise<void>(ok => window.addEventListener(name, () => ok(), {once:true}));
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
  const conn = {status:"connected",
    isAuthenticatedWith:(value:string) => conn.status === "connected" && value === rawToken,
    subscribe:(name:string, cb:EventListener) => { events.addEventListener(name, cb); return () => events.removeEventListener(name, cb); },
    query:async () => [{hosted:false}], liveTable:async () => () => {},
  };
  for (const event of ["reconnecting", "connected", "disconnected"]) window.addEventListener("fixture-"+event, () => {
    conn.status = event;
    events.dispatchEvent(new Event(event));
  });
  return conn;
}
let current: ReturnType<typeof socket>;
export const setWorkspaceWriteLocked = () => {};
export const getSurreal = () => current;
export const connectSurreal = async ({rawToken}:{rawToken:string}) => {
  if (++dials === 1) {
    document.body.dataset.handshake = "waiting";
    await signal("authenticate");
  }
  return current = socket(rawToken);
};
export const OidcExpiredError = Error, editorStore = {sheets:[]}, editorUi = {}, dashboardStore = {};
// Simulate a ticket snapshot moving ahead of the existing connection without a workspace entry.
window.addEventListener("ticket-beta", () => token = ticket("beta"));
