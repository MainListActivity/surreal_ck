import { installRejectionGuard } from "./process-rejection";
import { sendCompanyOpsAlert } from "./ops-alert/ops-alert";
import { installShutdown } from "./process-shutdown";
import { installSingleLineConsole } from "./console-single-line";
import { installSurrealWriteFence } from "./db/maintenance-fence";
import { startServer } from "./startup";

installSingleLineConsole();
installRejectionGuard(sendCompanyOpsAlert);
installSurrealWriteFence();

const running = await startServer();

installShutdown(running.shutdown);
