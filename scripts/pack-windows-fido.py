"""Assemble the private Windows x64 FIDO2 runtime without a target-side pip install."""
import hashlib
import io
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from urllib.request import urlopen
from zipfile import ZipFile


SOURCE = Path(__file__).resolve().parents[1] / "native" / "fido2"
CACHE = SOURCE / "out" / "downloads"


def verified_archive(url, expected):
    path = CACHE / url.rsplit("/", 1)[1]
    if path.exists():
        data = path.read_bytes()
        if hashlib.sha256(data).hexdigest() == expected:
            return data
    print(f"Downloading {path.name}", flush=True)
    with urlopen(url, timeout=60) as response:
        data = response.read()
    if hashlib.sha256(data).hexdigest() != expected:
        raise ValueError(f"SHA-256 mismatch: {path.name}")
    with tempfile.TemporaryDirectory(dir=CACHE) as directory:
        temp = Path(directory) / path.name
        temp.write_bytes(data)
        temp.replace(path)
    return data


def assemble(target):
    helper = target / "credentials.py"
    reader = target / "windows_reader.py"
    for script in (helper, reader):
        if not script.is_file():
            raise FileNotFoundError(script)
    CACHE.mkdir(parents=True, exist_ok=True)
    # Match the Scripts/python.exe layout used by the development environment.
    runtime = target / "runtime" / "Scripts"
    packages = runtime / "Lib" / "site-packages"
    for line in (SOURCE / "windows-x64.lock").read_text(encoding="ascii").splitlines():
        url, digest = line.split()
        with ZipFile(io.BytesIO(verified_archive(url, digest))) as archive:
            archive.extractall(packages if url.endswith(".whl") else runtime)

    # Keep the embedded interpreter isolated from PATH, PYTHONPATH and user site.
    (runtime / "python314._pth").write_text("python314.zip\n.\nLib/site-packages\n", encoding="ascii")
    for relative in (
        "python.exe", "python314.dll", "python3.dll", "python314.zip",
        "Lib/site-packages/fido2/pcsc.py",
        "Lib/site-packages/smartcard/scard/_scard.cp314-win_amd64.pyd",
        "Lib/site-packages/cryptography/hazmat/bindings/_rust.pyd",
        "Lib/site-packages/_cffi_backend.cp314-win_amd64.pyd",
        "Lib/site-packages/pycparser/__init__.py",
    ):
        if not (runtime / relative).is_file():
            raise FileNotFoundError(runtime / relative)

    if os.name == "nt":
        # Load the real helper and native extensions without accessing a device.
        check = (
            "import runpy, sys, _cffi_backend, smartcard.scard; "
            "from fido2.pcsc import CtapPcscDevice; "
            "runpy.run_path(sys.argv[1]); runpy.run_path(sys.argv[2])['_winscard']()"
        )
        subprocess.run([runtime / "python.exe", "-I", "-B", "-c", check, helper, reader], check=True)
    print("Packaged Windows x64 FIDO2 runtime")


if __name__ == "__main__":
    assemble(Path(sys.argv[1]).resolve())
