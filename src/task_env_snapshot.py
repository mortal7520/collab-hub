"""Git archive ingestion and snapshot object storage for task environments."""
import contextlib
import os
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

from task_env_errors import Failure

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
            # An explicit root directory lets Git archive represent an empty
            # commit after its global PAX header. The workspace already exists.
            archive_root = member.isdir() and member.name in (".", "./")
            if name.is_absolute() or ".." in name.parts or (not name.parts and not archive_root) or any(p.lower() == ".git" for p in name.parts):
                raise Failure("INVALID_ARCHIVE", "Invalid Git archive member path")
            target = workspace / name
            if name in seen or any(p.is_symlink() for p in target.parents):
                raise Failure("INVALID_ARCHIVE", "Duplicate path or symlink ancestor")
            seen.add(name)
            if archive_root:
                continue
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
