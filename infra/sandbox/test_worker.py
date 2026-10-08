import base64
import io
import json
import os
import tempfile
import unittest
from pathlib import Path

from worker import WorkerFailure, collect_files, read_request, valid_relative_path


def request(**overrides):
    body = {"version": 1, "runtime": "python", "source": "", "files": [], "timeoutMs": 30000}
    body.update(overrides)
    return io.BytesIO(json.dumps(body).encode("utf-8"))


class WorkerProtocolTests(unittest.TestCase):
    def test_strict_relative_paths(self):
        for path in ["/etc/passwd", "../foreign", "a/../b", "a\\b", "C:foo", "nul.txt", "x.", ".flowmind-program.py", "a/", "a\x00b"]:
            with self.subTest(path=path), self.assertRaises(WorkerFailure):
                valid_relative_path(path)

    def test_request_rejects_boolean_version_and_timeout(self):
        for fields in [{"version": True}, {"timeoutMs": True}, {"timeoutMs": 60001}]:
            with self.subTest(fields=fields), self.assertRaises(WorkerFailure):
                read_request(request(**fields))

    def test_duplicate_and_conflicting_paths(self):
        file = {"path": "notes", "contentsBase64": "YQ=="}
        for files in [[file, file], [file, {**file, "path": "notes/file"}]]:
            with self.subTest(files=files), self.assertRaises(WorkerFailure):
                read_request(request(files=files))

    def test_staged_bytes_are_bounded_across_files(self):
        content = base64.b64encode(b"a" * (256 * 1024 + 1)).decode()
        with self.assertRaises(WorkerFailure):
            read_request(request(files=[{"path": "one", "contentsBase64": content}, {"path": "two", "contentsBase64": content}]))

    def test_nested_changes_and_deletion_are_real_bytes(self):
        with tempfile.TemporaryDirectory(prefix="flowmind-worker-test-") as directory:
            root = Path(directory)
            (root / "nested").mkdir()
            (root / "nested/unchanged").write_bytes(b"same")
            (root / "nested/edited").write_bytes(b"after")
            initial = {"nested/unchanged": b"same", "nested/edited": b"before", "gone": b"deleted"}
            changes, deleted = collect_files(root, initial)
            self.assertEqual(changes, [{"path": "nested/edited", "contentsBase64": base64.b64encode(b"after").decode()}])
            self.assertEqual(deleted, ["gone"])

    def test_links_and_fifo_are_rejected_without_reading_targets(self):
        for kind in ["symlink", "hardlink", "fifo"]:
            with self.subTest(kind=kind), tempfile.TemporaryDirectory(prefix="flowmind-worker-test-") as directory:
                root = Path(directory) / "work"
                root.mkdir()
                outside = Path(directory) / "foreign"
                outside.write_bytes(b"foreign-private")
                if kind == "symlink":
                    (root / "linked").symlink_to(outside)
                elif kind == "hardlink":
                    os.link(outside, root / "linked")
                else:
                    os.mkfifo(root / "pipe")
                with self.assertRaises(WorkerFailure):
                    collect_files(root, {})
                self.assertEqual(outside.read_bytes(), b"foreign-private")

    def test_oversized_files_fail_before_whole_file_read(self):
        with tempfile.TemporaryDirectory(prefix="flowmind-worker-test-") as directory:
            root = Path(directory)
            with (root / "oversized").open("wb") as stream:
                stream.truncate(512 * 1024 + 1)
            with self.assertRaises(WorkerFailure):
                collect_files(root, {})


if __name__ == "__main__":
    unittest.main()
