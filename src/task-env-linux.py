#!/usr/bin/env python3
"""CollabHub's local, rootless Linux task environment backend."""
import argparse
import contextlib
import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import select
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import uuid


class Failure(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def emit(value, stream=sys.stdout):
    print(json.dumps(value, ensure_ascii=True, separators=(",", ":")), file=stream, flush=True)


def private_store():
    if sys.platform != "linux" or os.geteuid() == 0:
        raise Failure("LINUX_USER_REQUIRED", "Use an ordinary Linux user")
    path = Path(os.environ.get("COLLAB_HUB_ENV_STORE", Path.home() / ".local/state/collab-hub/task-envs"))
    if not path.is_absolute() or path.resolve() != path:
        raise Failure("INVALID_STORE", "Store must be an absolute native path without symlinks")
    # DrvFS can simulate Unix mode bits. Require a native Linux filesystem.
    mounts = []
    for line in Path("/proc/self/mountinfo").read_text().splitlines():
        fields, kind = line.split(" - ", 1)
        mount = re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), fields.split()[4])
        if path.is_relative_to(mount):
            mounts.append((len(mount), kind.split()[0]))
    if max(mounts, default=(0, ""))[1] not in {"ext4", "xfs", "btrfs", "tmpfs", "overlay"}:
        raise Failure("INVALID_STORE", "Select a Linux-native filesystem with private POSIX permissions")
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    entry = path.stat()
    if entry.st_uid != os.geteuid() or entry.st_mode & 0o077:
        raise Failure("INVALID_STORE", "Store must be private to its Linux owner")
    return path


def task_id(text):
    try:
        normalized = str(uuid.UUID(text))
    except (ValueError, AttributeError):
        raise Failure("INVALID_TASK_ID", "Expected a canonical UUID")
    if normalized != text.lower():
        raise Failure("INVALID_TASK_ID", "Expected a canonical UUID")
    return normalized


@contextlib.contextmanager
def exclusive(path):
    try:
        handle = (path / "task.json").open("rb")
    except FileNotFoundError:
        raise Failure("TASK_NOT_FOUND", "Unknown task")
    with handle:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Failure("TASK_BUSY", "Another operation owns this task")
        # Recreating a removed UUID must not transfer an old operation's lease.
        try:
            same = os.path.samestat(os.fstat(handle.fileno()), (path / "task.json").stat())
        except FileNotFoundError:
            same = False
        if not same:
            raise Failure("TASK_NOT_FOUND", "Task was removed")
        yield handle.fileno()


@contextlib.contextmanager
def catalog(store):
    fd = os.open(store, os.O_DIRECTORY | os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


class ConfirmedArchive:
    """Stream the tar, withholding its producer acknowledgement from tarfile."""
    def __init__(self, stream, expected):
        self.stream = stream
        self.expected = expected.encode("ascii")
        self.tail = b""
        self.finished = False

    def read(self, size):
        if self.finished:
            return b""
        while True:
            chunk = self.stream.read(size)
            if not chunk:
                if self.tail != self.expected:
                    raise Failure("INCOMPLETE_ARCHIVE", "Git archive did not report a successful exit")
                self.finished = True
                return b""
            block = self.tail + chunk
            keep = len(self.expected)
            self.tail = block[-keep:]
            if len(block) > keep:
                return block[:-keep]

    def confirm(self):
        while self.read(10240):
            pass


def unpack(workspace, revision, expected_trailer):
    seen = set()
    stream = ConfirmedArchive(sys.stdin.buffer, expected_trailer)
    with tarfile.open(fileobj=stream, mode="r|") as archive:
        for member in archive:
            name = Path(member.name)
            if name.is_absolute() or ".." in name.parts or not name.parts or any(p.lower() == ".git" for p in name.parts):
                raise Failure("INVALID_ARCHIVE", "Invalid Git archive member path")
            target = workspace / name
            if name in seen or any(p.is_symlink() for p in target.parents):
                raise Failure("INVALID_ARCHIVE", "Duplicate path or symlink ancestor")
            seen.add(name)
            filtered = tarfile.data_filter(member, workspace)
            target.parent.mkdir(parents=True, exist_ok=True)
            if filtered.isdir():
                target.mkdir(exist_ok=True)
            elif filtered.issym():
                if os.path.isabs(member.linkname) or not (target.parent / member.linkname).resolve().is_relative_to(workspace):
                    raise Failure("INVALID_ARCHIVE", "A source symlink leaves the workspace")
                target.symlink_to(member.linkname)
            elif filtered.isreg():
                with archive.extractfile(member) as inp, target.open("xb") as out:
                    shutil.copyfileobj(inp, out)
                target.chmod(0o755 if member.mode & 0o111 else 0o644)
            else:
                raise Failure("INVALID_ARCHIVE", "Only directories, files and relative source symlinks are supported")
        claimed = archive.pax_headers.get("comment")
        if claimed and re.fullmatch(r"(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})", claimed) and claimed.lower() != revision:
            raise Failure("REVISION_MISMATCH", "Git archive commit differs from the requested revision")
    stream.confirm()


def git_environment(repo, overlay):
    env = {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "GIT_CONFIG_NOSYSTEM": "1",
           "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_ATTR_NOSYSTEM": "1", "GIT_TERMINAL_PROMPT": "0"}
    if overlay:
        env.update(GIT_OBJECT_DIRECTORY=str(overlay), GIT_ALTERNATE_OBJECT_DIRECTORIES=str(repo / "objects"))
    return env


def git(repo, args, *, output=None, overlay=None):
    result = subprocess.run(["/usr/bin/git", "--git-dir=" + str(repo), *args], cwd="/", env=git_environment(repo, overlay),
                            stdin=subprocess.DEVNULL, stdout=output or subprocess.PIPE, stderr=subprocess.PIPE)
    if result.returncode:
        raise Failure("SNAPSHOT_ERROR", result.stderr.decode("utf-8", "replace").strip()[:400] or "Git plumbing failed")
    return (result.stdout or b"").strip()


@contextlib.contextmanager
def git_batch(repo, args, overlay):
    with tempfile.TemporaryFile() as errors:
        cmd = ["/usr/bin/git", "--git-dir=" + str(repo), *args]
        with subprocess.Popen(cmd, cwd="/", env=git_environment(repo, overlay),
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=errors) as child:
            try:
                yield child.stdin, child.stdout
                child.stdin.close()
                if child.wait():
                    raise Failure("SNAPSHOT_ERROR", "Git rejected the snapshot stream")
            except BaseException as err:
                if child.poll() is None:
                    child.kill()
                child.wait()
                with contextlib.suppress(BrokenPipeError):
                    child.stdin.close()
                if isinstance(err, (BrokenPipeError, Failure)) and child.returncode > 0:
                    errors.seek(0)
                    detail = errors.read(400).decode("utf-8", "replace").strip()
                    if detail:
                        raise Failure("SNAPSHOT_ERROR", detail) from err
                raise


def make_tree(repo, directory, overlay=None):
    # Each backend sees only its private object store. Git keeps ownership of
    # object hashing, packing and tree ordering for SHA-1 and SHA-256.
    pack_dir = repo / "objects" / "pack"
    if overlay is not None and not any(pack_dir.glob("pack-*.idx")):
        # Older tasks stored loose objects. Index an immutable pack once so
        # fast-import can reuse their blobs. Git leaves the original objects and
        # refs in place. The caller holds the task lease during this conversion.
        git(repo, ["-c", "pack.compression=1", "pack-objects", "--all", "--window=0", str(pack_dir / "pack")])
    mark = 0

    def oid_from(reply):
        oid = reply.readline().strip()
        if not re.fullmatch(rb"[a-f0-9]{40}|[a-f0-9]{64}", oid):
            raise Failure("SNAPSHOT_ERROR", "Git did not return a snapshot object ID")
        return oid

    with git_batch(repo, ["-c", "pack.compression=1", "-c", "fastimport.unpackLimit=0", "fast-import", "--quiet", "--depth=0"], overlay) as (blobs, blob_ids):
        blobs.write(b"feature done\n")

        def blob(size, chunks):
            nonlocal mark
            mark += 1
            blobs.write(f"blob\nmark :{mark}\ndata {size}\n".encode("ascii"))
            for chunk in chunks:
                blobs.write(chunk)
            blobs.write(f"\nget-mark :{mark}\n".encode("ascii"))
            blobs.flush()
            return oid_from(blob_ids)

        def file_chunks(stream, size):
            # Bound every write by the declared length. Guest bytes never
            # cross a fast-import protocol boundary, even if a file grows.
            remaining = size
            while remaining:
                chunk = stream.read(min(remaining, 256 * 1024))
                if not chunk:
                    raise Failure("WORKSPACE_CHANGED", "A workspace file shrank while taking its snapshot")
                remaining -= len(chunk)
                yield chunk

        def collect(fd):
            rows = []
            for name in os.listdir(fd):
                if name.lower() == ".git":
                    continue
                info = os.stat(name, dir_fd=fd, follow_symlinks=False)
                if stat.S_ISDIR(info.st_mode):
                    sub = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                    try:
                        value, mode = collect(sub), b"040000 tree"
                    finally:
                        os.close(sub)
                elif stat.S_ISLNK(info.st_mode):
                    contents = os.fsencode(os.readlink(name, dir_fd=fd))
                    value, mode = blob(len(contents), [contents]), b"120000 blob"
                elif stat.S_ISREG(info.st_mode):
                    file = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
                    with os.fdopen(file, "rb") as stream:
                        before = os.fstat(file)
                        if not stat.S_ISREG(before.st_mode) or not os.path.samestat(info, before):
                            raise Failure("WORKSPACE_CHANGED", "A workspace file was replaced during its snapshot")
                        value = blob(before.st_size, file_chunks(stream, before.st_size))
                        if stream.read(1) or before.st_ctime_ns != os.fstat(file).st_ctime_ns:
                            raise Failure("WORKSPACE_CHANGED", "A workspace file changed while taking its snapshot")
                    mode = b"100755 blob" if before.st_mode & 0o111 else b"100644 blob"
                else:
                    raise Failure("UNSUPPORTED_FILE", "Special files cannot be exported as a Git patch")
                rows.append((mode, os.fsencode(name), value))
            return rows

        fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            source = collect(fd)
        finally:
            os.close(fd)
        blobs.write(b"done\n")

    # The importer has published its pack. A second batch builds directories
    # bottom-up and retains empty trees, path ordering and exact Git modes.
    with git_batch(repo, ["mktree", "-z", "--batch"], overlay) as (trees, tree_ids):
        def write(rows):
            entries = []
            for mode, name, value in rows:
                oid = write(value) if mode == b"040000 tree" else value
                entries.append(mode + b" " + oid + b"\t" + name + b"\0")
            trees.write(b"".join(entries) + b"\0")
            trees.flush()
            return oid_from(tree_ids)

        return write(source).decode("ascii")

def create(store, key, revision, role, populate, source_task_id=None):
    if not re.fullmatch(r"(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})", revision):
        raise Failure("INVALID_REVISION", "Expected a full Git object name")
    revision = revision.lower()
    if (store / key).exists():
        raise Failure("TASK_EXISTS", "This task already exists")
    staging = Path(tempfile.mkdtemp(prefix="." + key + "-", dir=store))
    try:
        for name in ("workspace", "home", "tmp"):
            (staging / name).mkdir(mode=0o700)
        populate(staging / "workspace")
        repo = staging / "baseline.git"
        object_format = "sha256" if len(revision) == 64 else "sha1"
        git(repo, ["init", "--quiet", "--bare", "--template=", "--object-format=" + object_format, str(repo)])
        base = make_tree(repo, staging / "workspace")
        git(repo, ["update-ref", "refs/task/source", base])
        metadata = dict(id=key, role=role, revision=revision, snapshot_tree=base,
                        instance_id=uuid.uuid4().hex, created_at=datetime.datetime.now(datetime.timezone.utc).isoformat())
        if source_task_id is not None:
            metadata["source_task_id"] = source_task_id
        (staging / "task.json").write_text(json.dumps(metadata), encoding="utf-8")
        with catalog(store):
            if (store / key).exists():
                raise Failure("TASK_EXISTS", "This task already exists")
            staging.rename(store / key)
        return metadata
    finally:
        if staging.exists():
            delete_tomb(staging)


def handoff(store, source, destination):
    path = store / source
    with exclusive(path):
        info = metadata(path)
        if info["role"] != "implement":
            raise Failure("INVALID_HANDOFF_SOURCE", "A review handoff requires an implementation environment")
        def copy_workspace(workspace):
            shutil.copytree(path / "workspace", workspace, symlinks=True, dirs_exist_ok=True,
                            ignore=lambda _dir, names: [name for name in names if name.lower() == ".git"])
        return create(store, destination, info["revision"], "review", copy_workspace, source)


def task_binding(handle, info):
    generation = info.get("instance_id")
    if not generation:
        generation = [os.fstat(handle.fileno()).st_ino, info.get("created_at")]
    identity = [info["id"], info["role"], info.get("snapshot_tree"), generation]
    return hashlib.sha256(json.dumps(identity).encode("utf-8")).hexdigest()


def metadata(path, report_state=False, report_binding=False):
    try:
        with (path / "task.json").open(encoding="utf-8") as handle:
            result = json.load(handle)
            if report_state:
                try:
                    fcntl.flock(handle, fcntl.LOCK_SH | fcntl.LOCK_NB)
                    result["busy"] = False
                except BlockingIOError:
                    result["busy"] = True
            if report_binding:
                return result, task_binding(handle, result)
            return result
    except FileNotFoundError:
        raise Failure("TASK_NOT_FOUND", "Unknown task")


def delete_tomb(tomb):
    # Guest-created directories can have mode 000. Only this detached tree
    # is writable here; the lease excludes all live guest processes.
    for directory, children, _ in os.walk(tomb, followlinks=False):
        for name in children:
            entry = Path(directory) / name
            if stat.S_ISDIR(entry.lstat().st_mode):
                entry.chmod(0o700)
    shutil.rmtree(tomb)


def remove(store, key):
    # Serialize publication/removal of the name. Only operator removal touches
    # a tomb; repeating the command also finishes an interrupted deletion.
    with catalog(store):
        target = store / key
        tombs = list(store.glob(".removing-" + key + "-*"))
        if target.exists():
            with exclusive(target):
                tomb = store / (".removing-" + key + "-" + uuid.uuid4().hex)
                target.rename(tomb)
                tombs.append(tomb)
        for tomb in tombs:
            delete_tomb(tomb)
    return {"ok": True, "removed": bool(tombs), "id": key}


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


def binding_id(value):
    if not re.fullmatch(r"[a-f0-9]{64}", value):
        raise Failure("INVALID_TASK_BINDING", "Invalid task binding ID")
    return value


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise Failure("INVALID_ARGUMENT", message)


def main():
    os.umask(0o077)
    parser = Parser()
    subs = parser.add_subparsers(dest="action", required=True)
    for name in ("create", "handoff", "status", "list", "run", "export", "remove"):
        sub = subs.add_parser(name)
        if name != "list":
            sub.add_argument("--id", required=True, type=task_id)
        if name == "create":
            sub.add_argument("--revision", required=True)
            sub.add_argument("--role", required=True, choices=("implement", "review"))
            sub.add_argument("--archive-trailer", required=True, type=binding_id)
        if name == "handoff":
            sub.add_argument("--destination", required=True, type=task_id)
        if name == "run":
            sub.add_argument("--mcp-control-stdin", action="store_true")
            sub.add_argument("--binding-id", type=binding_id)
            sub.add_argument("command", nargs=argparse.REMAINDER)
    options = parser.parse_args()
    store = private_store()
    if options.action == "list":
        with catalog(store):
            tasks = [metadata(p, report_state=True) for p in sorted(store.iterdir()) if re.fullmatch(r"[a-f0-9-]{36}", p.name) and p.is_dir()]
        emit(dict(ok=True, tasks=tasks))
        return 0
    key = options.id
    target = store / key
    if options.action == "status":
        info, binding = metadata(target, report_state=True, report_binding=True)
        emit(dict(ok=True, task=info, binding_id=binding, store=str(store), distro=os.environ.get("WSL_DISTRO_NAME")))
        return 0
    if options.action == "create":
        emit(dict(ok=True, task=create(store, key, options.revision, options.role,
                                      lambda workspace: unpack(workspace, options.revision.lower(), options.archive_trailer))))
        return 0
    if options.action == "handoff":
        emit(dict(ok=True, task=handoff(store, key, options.destination)))
        return 0
    if options.action == "remove":
        emit(remove(store, key))
        return 0
    with exclusive(target) as lease:
        if options.action == "run":
            cmd = options.command
            with os.fdopen(os.dup(lease), encoding="utf-8") as handle:
                info = json.load(handle)
                if options.binding_id and task_binding(handle, info) != options.binding_id:
                    raise Failure("TASK_BINDING_CHANGED", "This client is attached to a different task instance")
            return run(target, info, cmd[1:] if cmd[:1] == ["--"] else cmd, lease, options.mcp_control_stdin)
        else:
            info = metadata(target)
            repo = target / "baseline.git"
            with tempfile.TemporaryDirectory(dir=target) as objects:
                current = make_tree(repo, target / "workspace", objects)
                git(repo, ["diff-tree", "-r", "-p", "--binary", "--full-index", "--no-renames",
                           "--no-ext-diff", "--no-textconv", info["snapshot_tree"], current], output=sys.stdout.buffer, overlay=objects)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (Failure, OSError, ValueError, tarfile.TarError, RuntimeError) as error:
        emit(dict(ok=False, code=getattr(error, "code", "TASK_ENV_ERROR"), error=str(error)), sys.stderr)
        sys.exit(1)
