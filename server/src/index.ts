import { installShutdown } from "./process-shutdown";
import { installSingleLineConsole } from "./console-single-line";
import { installSurrealWriteFence } from "./db/maintenance-fence";
import { startServer } from "./startup";

installSingleLineConsole();
installSurrealWriteFence();

const running = await startServer();

installShutdown(running.shutdown);
