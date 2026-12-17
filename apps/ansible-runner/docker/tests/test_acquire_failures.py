import importlib.util
import io
import pathlib
import tempfile
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("acquire", pathlib.Path(__file__).parents[1] / "acquire.py")
acquire = importlib.util.module_from_spec(spec)
spec.loader.exec_module(acquire)


class AcquireFailures(unittest.TestCase):
    def test_invalid_ref_is_rejected_before_clone(self):
        processes = []
        real_popen = acquire.subprocess.Popen

        def start(*args, **kwargs):
            process = real_popen(*args, **kwargs)
            processes.append(process)
            return process

        try:
            with patch.object(acquire.subprocess, "Popen", side_effect=start) as popen:
                with self.assertRaisesRegex(ValueError, "^reference not found$"):
                    acquire.acquire(pathlib.Path("/controller"), pathlib.Path("/checkout"), "https://example.test/repo", "bad..ref", "anonymous", "/home")
        finally:
            for process in processes:
                process.stdout.close()
                process.stderr.close()
        self.assertEqual(popen.call_count, 1)
        command = popen.call_args.args[0]
        self.assertEqual(command[-3:], ["check-ref-format", "--allow-onelevel", "bad..ref"])

    def test_git_diagnostics_become_only_fixed_categories(self):
        class Process:
            stdout = io.BytesIO()

            def __init__(self, diagnostic):
                self.stderr = io.BytesIO(diagnostic)

            def wait(self):
                return 1

        for diagnostic, expected in [
            (b"fatal: Could not resolve host: user:secret@example.test", "transport unavailable"),
            (b"fatal: Couldn't find remote ref private-ref", "reference not found"),
            (b"fatal: server says secret", "git command failed"),
        ]:
            with self.subTest(expected=expected), patch.object(acquire.subprocess, "Popen", return_value=Process(diagnostic)):
                with self.assertRaisesRegex(ValueError, f"^{expected}$"):
                    acquire.acquire(pathlib.Path("/controller"), pathlib.Path("/checkout"), "https://example.test/repo", "", "anonymous", "/home")

    def test_tree_and_size_failures_are_distinct(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            controller = root / "controller"
            checkout = root / "checkout"
            controller.mkdir()
            checkout.mkdir()
            item = checkout / "file"
            item.write_bytes(b"version https://git-lfs.github.com/spec/v1\n")
            with self.assertRaisesRegex(ValueError, "^unsupported repository tree$"):
                acquire.emit_response(controller, checkout, "a" * 40)
            with item.open("wb") as file:
                file.truncate(2 * 1024 * 1024 + 1)
            with self.assertRaisesRegex(ValueError, "^snapshot limit exceeded$"):
                acquire.emit_response(controller, checkout, "a" * 40)


if __name__ == "__main__":
    unittest.main()
