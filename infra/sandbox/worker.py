import base64
import json
import os
import re
import selectors
import signal
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import BinaryIO

MAX_MESSAGE_BYTES = 1024 * 1024
MAX_SOURCE_BYTES = 768 * 1024
MAX_FILE_BYTES = 512 * 1024
MAX_FILES = 128
MAX_STAGED_BYTES = 512 * 1024
MAX_ENTRIES = 2048
PROGRAM_NAME = ".flowmind-program.py"


class WorkerFailure(Exception):
    pass


def valid_relative_path(raw: object) -> str:
    if not isinstance(raw, str) or not raw or len(raw.encode("utf-8")) > 4096:
        raise WorkerFailure("invalid workspace path")
    if raw.startswith("/") or "\\" in raw or ":" in raw or any(ord(char) < 32 or ord(char) == 127 for char in raw):
        raise WorkerFailure("invalid workspace path")
    components = raw.split("/")
    if len(components) > 32 or any(not component for component in components):
        raise WorkerFailure("invalid workspace path")
    for component in components:
        if component in (".", "..") or component.endswith((".", " ")) or len(component.encode("utf-8")) > 255:
            raise WorkerFailure("invalid workspace path")
        if component.startswith(".flowmind-") or re.fullmatch(r"(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?", component, re.I):
            raise WorkerFailure("invalid workspace path")
    return raw


def read_request(stream: BinaryIO) -> dict:
    encoded = stream.read(MAX_MESSAGE_BYTES + 1)
    if len(encoded) > MAX_MESSAGE_BYTES:
        raise WorkerFailure("sandbox request exceeds its limit")
    request = json.loads(encoded.decode("utf-8"))
    if not isinstance(request, dict) or type(request.get("version")) is not int or request["version"] != 1 or request.get("runtime") != "python":
        raise WorkerFailure("sandbox runtime is unavailable")
    source = request.get("source")
    files = request.get("files", [])
    timeout_ms = request.get("timeoutMs")
    if not isinstance(source, str) or len(source.encode("utf-8")) > MAX_SOURCE_BYTES or not isinstance(files, list):
        raise WorkerFailure("sandbox request is invalid")
    if type(timeout_ms) is not int or timeout_ms <= 0 or timeout_ms > 60000 or len(files) > MAX_FILES:
        raise WorkerFailure("sandbox request exceeds its limit")
    normalized = {}
    total_file_bytes = 0
    for raw_file in files:
        if not isinstance(raw_file, dict):
            raise WorkerFailure("sandbox file is invalid")
        file_path = valid_relative_path(raw_file.get("path"))
        if file_path in normalized:
            raise WorkerFailure("sandbox file paths must be unique")
        encoded_file = raw_file.get("contentsBase64")
        if not isinstance(encoded_file, str):
            raise WorkerFailure("sandbox file content is invalid")
        content = base64.b64decode(encoded_file, validate=True)
        if len(content) > MAX_FILE_BYTES or base64.b64encode(content).decode("ascii") != encoded_file:
            raise WorkerFailure("sandbox input file exceeds its bounds")
        total_file_bytes += len(content)
        if total_file_bytes > MAX_STAGED_BYTES:
            raise WorkerFailure("sandbox staged file bytes exceed their limit")
        normalized[file_path] = content
    paths = set(normalized)
    for file_path in paths:
        parts = file_path.split("/")
        if any("/".join(parts[:index]) in paths for index in range(1, len(parts))):
            raise WorkerFailure("sandbox input file paths conflict")
    return {"source": source, "files": normalized, "timeoutMs": timeout_ms}


def check_profile() -> None:
    if sys.platform != "linux" or os.getuid() != 65532 or os.getgid() != 65532:
        raise WorkerFailure("sandbox UID profile is unavailable")
    status = Path("/proc/self/status").read_text()
    for field, value in (("CapEff", "0000000000000000"), ("NoNewPrivs", "1"), ("Seccomp", "2")):
        if not re.search(rf"^{field}:\s*{value}\s*$", status, re.M):
            raise WorkerFailure("sandbox process profile is unavailable")
    if not os.statvfs("/").f_flag & os.ST_RDONLY or set(os.listdir("/sys/class/net")) != {"lo"}:
        raise WorkerFailure("sandbox root or network profile is unavailable")
    if "docker-default" not in Path("/proc/self/attr/current").read_text():
        raise WorkerFailure("sandbox AppArmor profile is unavailable")


def collect_files(root: Path, initial: dict[str, bytes]) -> tuple[list[dict], list[str]]:
    changes = []
    current = set()
    entries = 0
    total_bytes = 0

    def walk(directory_fd: int, prefix: str, depth: int) -> None:
        nonlocal entries, total_bytes
        if depth > 32:
            raise WorkerFailure("sandbox output depth exceeds its limit")
        with os.scandir(directory_fd) as iterator:
            for entry in iterator:
                entries += 1
                if entries > MAX_ENTRIES:
                    raise WorkerFailure("sandbox output entry count exceeds its limit")
                relative = f"{prefix}/{entry.name}" if prefix else entry.name
                if relative == PROGRAM_NAME:
                    continue
                valid_relative_path(relative)
                metadata = entry.stat(follow_symlinks=False)
                if stat.S_ISDIR(metadata.st_mode):
                    child_fd = os.open(entry.name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory_fd)
                    try:
                        walk(child_fd, relative, depth + 1)
                    finally:
                        os.close(child_fd)
                    continue
                if not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink != 1 or metadata.st_size > MAX_FILE_BYTES:
                    raise WorkerFailure("sandbox produced an invalid or oversized file")
                descriptor = os.open(entry.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory_fd)
                with os.fdopen(descriptor, "rb") as stream:
                    opened = os.fstat(stream.fileno())
                    if not stat.S_ISREG(opened.st_mode) or opened.st_nlink != 1:
                        raise WorkerFailure("sandbox produced a linked or non-regular file")
                    content = stream.read(MAX_FILE_BYTES + 1)
                if len(content) > MAX_FILE_BYTES:
                    raise WorkerFailure("sandbox output file exceeds its limit")
                current.add(relative)
                if len(current) > MAX_FILES:
                    raise WorkerFailure("sandbox output file count exceeds its limit")
                if initial.get(relative) == content:
                    continue
                total_bytes += len(content)
                if total_bytes > MAX_FILE_BYTES:
                    raise WorkerFailure("sandbox changed-file bytes exceed their limit")
                changes.append({"path": relative, "contentsBase64": base64.b64encode(content).decode("ascii")})

    root_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        walk(root_fd, "", 0)
    finally:
        os.close(root_fd)
    deleted = sorted(set(initial) - current)
    if len(changes) + len(deleted) > MAX_FILES:
        raise WorkerFailure("sandbox changed-file count exceeds its limit")
    return sorted(changes, key=lambda item: item["path"]), deleted


def stop_process_group(process: subprocess.Popen) -> None:
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    process.wait(timeout=1)


def bounded_process_output(process: subprocess.Popen, timeout_ms: int) -> tuple[bytes, bytes]:
    outputs = {"stdout": bytearray(), "stderr": bytearray()}
    deadline = time.monotonic() + timeout_ms / 1000
    try:
        with selectors.DefaultSelector() as selector:
            for name in outputs:
                stream = getattr(process, name)
                os.set_blocking(stream.fileno(), False)
                selector.register(stream, selectors.EVENT_READ, name)
            while selector.get_map():
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise WorkerFailure("sandbox execution timed out")
                for key, _ in selector.select(min(remaining, 0.1)):
                    chunk = os.read(key.fileobj.fileno(), 65536)
                    if not chunk:
                        selector.unregister(key.fileobj)
                        continue
                    output = outputs[key.data]
                    if len(output) + len(chunk) > MAX_MESSAGE_BYTES // 4:
                        raise WorkerFailure("sandbox process output exceeds its limit")
                    output.extend(chunk)
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise WorkerFailure("sandbox execution timed out")
            process.wait(timeout=remaining)
        return bytes(outputs["stdout"]), bytes(outputs["stderr"])
    finally:
        stop_process_group(process)
        process.stdout.close()
        process.stderr.close()


def execute(request: dict) -> dict:
    with tempfile.TemporaryDirectory(prefix="flowmind-run-", dir="/workspace") as directory:
        root = Path(directory)
        for file_path, content in request["files"].items():
            destination = root / file_path
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes(content)
        program = root / PROGRAM_NAME
        program.write_text(request["source"], encoding="utf-8")
        process = subprocess.Popen(
            ["/usr/local/bin/python3", "-I", str(program)], cwd=str(root),
            env={"PATH": "/usr/local/bin:/usr/bin:/bin", "PYTHONNOUSERSITE": "1", "PYTHONDONTWRITEBYTECODE": "1"},
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True,
        )
        stdout, stderr = bounded_process_output(process, request["timeoutMs"])
        if process.returncode != 0:
            return {"version": 1, "ok": False, "exitCode": process.returncode, "stdout": stdout.decode("utf-8", "replace"),
                    "stderr": stderr.decode("utf-8", "replace"), "files": [], "deletedFiles": []}
        changes, deleted = collect_files(root, request["files"])
        return {"version": 1, "ok": True, "exitCode": 0, "stdout": stdout.decode("utf-8", "replace"),
                "stderr": stderr.decode("utf-8", "replace"), "files": changes, "deletedFiles": deleted}


def failed_response(message: str) -> dict:
    return {"version": 1, "ok": False, "exitCode": 1, "stdout": "", "stderr": message, "files": [], "deletedFiles": []}


def main() -> None:
    try:
        check_profile()
        response = execute(read_request(sys.stdin.buffer))
        encoded = json.dumps(response, separators=(",", ":"), ensure_ascii=True).encode("utf-8")
        if len(encoded) > MAX_MESSAGE_BYTES:
            raise WorkerFailure("sandbox result exceeds its limit")
    except WorkerFailure as error:
        encoded = json.dumps(failed_response(str(error)), separators=(",", ":")).encode("utf-8")
    except Exception:
        encoded = json.dumps(failed_response("sandbox worker failed"), separators=(",", ":")).encode("utf-8")
    sys.stdout.buffer.write(encoded)
    sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
