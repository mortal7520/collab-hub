"""Namespace launch and process lease supervision for task environments."""
import os
import select
import stat
import subprocess
import sys
import time
from pathlib import Path

from task_env_errors import Failure

def trusted_executable(path):
    try:
        entry = path.stat()
    except FileNotFoundError:
        return False
    return (stat.S_ISREG(entry.st_mode) and entry.st_uid in (0, os.geteuid())
            and not entry.st_mode & (stat.S_ISUID | stat.S_ISGID | 0o022) and os.access(path, os.X_OK))


def run_with_lease(args, lease, controlled):
    # Bubblewrap's PID 1 retains --sync-fd. Give it only an anonymous pipe,
    # never a descriptor for the host ledger or workspace. A host-side waiter
    # owns the same flock until the sandbox closes its pipe, even if our
    # coordinator dies between fork and spawn.
    if controlled and select.select([sys.stdin.buffer], [], [], 0)[0]:
        return 130
    reader, writer = os.pipe()
    waiter = os.fork()
    if waiter == 0:
        try:
            os.setsid()
            # The lease keeper only needs these two descriptors. Closing ranges
            # avoids racing the descriptor used to enumerate /proc/self/fd.
            low, high = sorted((reader, lease))
            os.closerange(0, low)
            os.closerange(low + 1, high)
            os.closerange(high + 1, os.sysconf("SC_OPEN_MAX"))
            while os.read(reader, 4096):
                pass
        finally:
            os._exit(0)
    os.close(reader)
    try:
        try:
            child = subprocess.Popen([args[0], "--sync-fd", str(writer), *args[1:]], stdin=subprocess.DEVNULL if controlled else None,
                                     cwd="/", pass_fds=(writer,), env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"})
        finally:
            os.close(writer)
        try:
            # The dedicated MCP control pipe belongs to this invocation only.
            # EOF includes server death. The guest gets /dev/null, never this fd.
            if controlled:
                deadline = time.monotonic() + 300
                while child.poll() is None:
                    if time.monotonic() >= deadline or select.select([sys.stdin.buffer], [], [], 0.1)[0]:
                        child.kill()
                        break
            return child.wait()
        except BaseException:
            child.kill()
            child.wait()
            raise
    finally:
        os.waitpid(waiter, 0)


def run(task, info, argv, lease, controlled=False):
    if not argv:
        raise Failure("MISSING_COMMAND", "Supply a guest command after --")
    bwrap = next((p for p in (Path.home() / ".local/bin/bwrap", Path("/usr/bin/bwrap")) if trusted_executable(p)), None)
    if bwrap is None:
        raise Failure("SANDBOX_UNAVAILABLE", "Install the host's rootless bubblewrap executable")
    args = [str(bwrap), "--unshare-user", "--unshare-ipc", "--unshare-pid", "--unshare-net",
            "--unshare-uts", "--disable-userns", "--uid", "65534", "--gid", "65534",
            "--cap-drop", "ALL", "--new-session", "--die-with-parent", "--hostname", "collabhub-task",
            "--clearenv", "--dev", "/dev", "--proc", "/proc"]
    for name in ("bin", "lib", "lib64", "share"):
        source = "/usr/" + name
        if os.path.isdir(source):
            args.extend(["--ro-bind", source, source])
    for name in ("bin", "lib", "lib64"):
        if os.path.isdir("/usr/" + name):
            args.extend(["--symlink", "usr/" + name, "/" + name])
    node = (Path.home() / ".local/bin/node").resolve()
    if trusted_executable(node):
        args.extend(["--ro-bind", str(node), "/usr/local/bin/node"])
    args.extend(["--ro-bind" if info["role"] == "review" else "--bind", str(task / "workspace"), "/workspace",
                 "--bind", str(task / "home"), "/home/agent", "--bind", str(task / "tmp"), "/tmp",
                 "--setenv", "HOME", "/home/agent", "--setenv", "TMPDIR", "/tmp", "--setenv", "TEMP", "/tmp",
                 "--setenv", "TMP", "/tmp", "--setenv", "LANG", "C.UTF-8",
                 "--setenv", "PATH", "/usr/local/bin:/usr/bin:/bin", "--chdir", "/workspace", "--remount-ro", "/", "--", *argv])
    status = run_with_lease(args, lease, controlled)
    return status if status >= 0 else 128 - status
