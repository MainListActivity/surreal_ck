#include <libproc.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/proc_info.h>
// Check only the named worker of the QA client. No stack or memory dump.
int main(int argc, char **argv) {
    if (argc != 2) return 2;
    int pid = atoi(argv[1]);
    if (pid <= 1) return 2;
    uint64_t threads[2048];
    int n = proc_pidinfo(pid, PROC_PIDLISTTHREADS, 0, threads, sizeof threads);
    if (n <= 0 || n >= (int)sizeof threads) return 2;
    int seen = 0;
    for (int i = 0; i < n / (int)sizeof *threads; ++i) {
        struct proc_threadinfo t = {0};
        if (proc_pidinfo(pid, PROC_PIDTHREADINFO, threads[i], &t, sizeof t) != sizeof t) continue;
        ++seen;
        if (strncmp(t.pth_name, "chat-keychain", sizeof t.pth_name) == 0) return 0;
    }
    return seen ? 1 : 2;
}
