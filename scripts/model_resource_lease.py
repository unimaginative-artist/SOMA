"""Cross-process counterpart of core/training/GpuTrainingLock.cjs (stdlib only)."""

import contextvars
import ctypes
import json
import os
import time
import uuid
from pathlib import Path

_current = contextvars.ContextVar("soma_resource_lease", default=None)


def process_alive(pid):
    if not isinstance(pid, int) or pid <= 0:
        return True  # Unknown ownership fails closed.
    if os.name == "nt":
        from ctypes import wintypes
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.restype = wintypes.HANDLE
        kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        handle = kernel.OpenProcess(0x1000, False, pid)
        if not handle:
            return ctypes.get_last_error() != 87
        try:
            code = wintypes.DWORD()
            return not kernel.GetExitCodeProcess(handle, ctypes.byref(code)) or code.value == 259
        finally:
            kernel.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def inspect_lease(file):
    try:
        data = json.loads(file.read_text(encoding="utf-8"))
        held = (not data.get("ownerThreadExited") and not data.get("ownerFinished") and process_alive(data.get("pid"))) or any(
            process_alive(pid) for pid in data.get("childPids", []))
        return True, held, data
    except FileNotFoundError:
        return False, False, None
    except (OSError, ValueError, AttributeError, TypeError):
        return True, True, None


class ModelResourceLease:
    def __init__(self, owner="SOMA Python", kind="inference"):
        root = Path(os.environ.get("SOMA_RESOURCE_ROOT", os.getcwd()))
        self.file = Path(os.environ.get("SOMA_LARGE_MODEL_LEASE_PATH", str(root / "data/large-model-lease.json"))).resolve()
        self.legacy = [root / ".soma/gpu_training.lock", root / "server/.soma/trainer.lock"]
        self.owner = owner
        self.kind = kind
        self.lease = None
        self.context_token = None
        self.borrowed = False

    def _busy(self):
        return any(inspect_lease(file)[1] for file in [self.file, *self.legacy])

    def __enter__(self):
        current = _current.get()
        stored = inspect_lease(self.file)[2]
        if current and stored and current[0] == str(self.file) and current[1] == stored.get("token"):
            self.borrowed = True
            return self
        if self._busy():
            raise RuntimeError("MODEL_RESOURCE_BUSY: another operation owns model resources")
        self.file.parent.mkdir(parents=True, exist_ok=True)
        guard = Path(str(self.file) + ".reclaim")
        guarded = False
        try:
            guard.mkdir()
            guarded = True
            if self._busy():
                raise RuntimeError("MODEL_RESOURCE_BUSY: another operation owns model resources")
            if inspect_lease(self.file)[0]:
                self.file.unlink()
            now = int(time.time() * 1000)
            lease = {"owner": self.owner, "kind": self.kind, "pid": os.getpid(),
                     "token": str(uuid.uuid4()), "time": now, "acquiredAt": now, "expiresAt": now + 3600000}
            with self.file.open("x", encoding="utf-8") as handle:
                json.dump(lease, handle)
            self.lease = lease
            self.context_token = _current.set((str(self.file), lease["token"]))
            return self
        except FileExistsError as error:
            raise RuntimeError("MODEL_RESOURCE_BUSY: another operation owns model resources") from error
        finally:
            if guarded:
                guard.rmdir()

    def __exit__(self, *_args):
        if self.borrowed:
            return
        try:
            stored = inspect_lease(self.file)[2]
            if self.lease and stored and stored.get("token") == self.lease["token"] and stored.get("pid") == os.getpid():
                self.file.unlink()
        finally:
            if self.context_token is not None:
                _current.reset(self.context_token)
