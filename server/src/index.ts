import { installRejectionGuard } from "./process-rejection";
import { sendCompanyOpsAlert } from "./ops-alert/ops-alert";
import { installShutdown } from "./process-shutdown";
import { installSingleLineConsole } from "./console-single-line";
import { installSurrealWriteFence } from "./db/maintenance-fence";
import { startServer } from "./startup";

installSingleLineConsole();
installSurrealWriteFence();

const running = await startServer();

installRejectionGuard(sendCompanyOpsAlert);
installShutdown(running.shutdown);
