"""Bundle only the helper's actual non-system dylib closure beside the binary."""
from pathlib import Path
import shutil
import subprocess
import os

base=Path(__file__).resolve().parent
out=base/'out'
lib=out/'lib'
prefix=base/'.cache/prefix/lib'
queue=[out/'termdesk-freerdp']
seen=set()
# This directory contains generated dependencies only. Refresh them when the
# FreeRDP build options change; retaining an old dylib silently breaks the build.
for old in lib.glob('*.dylib'):
    old.unlink()

def run(*args):
    return subprocess.check_output(args,text=True)

while queue:
    binary=queue.pop(0)
    if binary in seen: continue
    seen.add(binary)
    # otool's first entry for dylibs is the library's own install name.
    lines=run('otool','-L',str(binary)).splitlines()[1:]
    for line in lines:
        dependency=line.strip().split(' (',1)[0]
        if dependency.startswith(('/usr/lib/','/System/Library/')): continue
        name=Path(dependency).name
        if binary.parent==lib and name==binary.name: continue
        source=Path(dependency)
        if dependency.startswith('@rpath/'):
            source=prefix/name
        elif dependency.startswith('@loader_path/'):
            source=binary.parent/dependency.removeprefix('@loader_path/')
        target=lib/name
        if not target.exists():
            if not source.is_file(): raise SystemExit('Missing runtime library: '+dependency)
            shutil.copy2(source.resolve(),target)
            target.chmod(0o755)
        replacement=('@loader_path/' if binary.parent==lib else '@rpath/')+name
        if replacement!=dependency:
            subprocess.check_call(['install_name_tool','-change',dependency,replacement,str(binary)])
        queue.append(target)
    if binary.parent==lib:
        subprocess.check_call(['install_name_tool','-id','@rpath/'+binary.name,str(binary)])

for binary in seen:
    if binary.parent==lib:
        subprocess.check_call(['codesign','--force','--sign','-',str(binary)])
# Retain upstream notices with the isolated native runtime.
shutil.copy2(base/'.cache/FreeRDP-3.33.1/LICENSE',out/'FreeRDP-LICENSE')
openssl=Path(os.environ.get('TERMDESK_RDP_OPENSSL_DIR',str(base/'.cache/openssl-macos12')))
for name in ('LICENSE.txt','LICENSE'):
    if (openssl/name).exists():
        shutil.copy2(openssl/name,out/'OpenSSL-LICENSE')
        break
jansson=Path('/opt/homebrew/opt/jansson/LICENSE')
if (lib/'libjansson.4.dylib').exists() and jansson.exists(): shutil.copy2(jansson,out/'Jansson-LICENSE')
else: (out/'Jansson-LICENSE').unlink(missing_ok=True)
