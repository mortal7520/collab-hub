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
import shutil
import stat
import sys
import tarfile
import tempfile
import uuid

from task_env_errors import Failure
from task_env_guest import run
from task_env_snapshot import git, make_tree, unpack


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
