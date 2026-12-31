// The Linux start script checks the listener's ELF path through /proc.
// Keep this packaged process alive for the lifetime of the Node HTTPS fixture.
// The child inherits the parent-control FIFO and exits when the writer closes.
#include <signal.h>
#include <sys/prctl.h>
#include <sys/wait.h>
#include <unistd.h>

int main(int argc, char **argv) {
    const pid_t parent = getpid();
    pid_t child = fork();
    if (child < 0) return 1;
    if (child == 0) {
        if (prctl(PR_SET_PDEATHSIG, SIGTERM) || getppid() != parent) return 1;
        char *args[argc + 2];
        args[0] = NODE_EXECUTABLE;
        args[1] = FIXTURE_MODULE;
        for (int i = 1; i <= argc; ++i) args[i + 1] = argv[i];
        execv(args[0], args);
        return 1;
    }
    int status;
    if (waitpid(child, &status, 0) != child || !WIFEXITED(status)) return 1;
    return WEXITSTATUS(status);
}
