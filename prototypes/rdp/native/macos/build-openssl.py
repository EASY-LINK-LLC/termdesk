"""Build the private macOS 12 RDP TLS runtime; no system installation."""
from pathlib import Path
import urllib.request,hashlib,tarfile,subprocess,os,shutil
cache=Path(__file__).resolve().parent/'.cache'
cache.mkdir(exist_ok=True)
name='openssl-3.6.2';base='https://github.com/openssl/openssl/releases/download/'+name+'/'
archive=cache/(name+'.tar.gz')
for suffix in ('.tar.gz',):
 p=cache/(name+suffix)
 if not p.exists():
  with urllib.request.urlopen(base+name+suffix,timeout=60) as r,p.open('wb') as out:
   while b:=r.read(1024*1024):out.write(b)
expected='aaf51a1fe064384f811daeaeb4ec4dce7340ec8bd893027eee676af31e83a04f'
assert hashlib.sha256(archive.read_bytes()).hexdigest()==expected
if not (cache/name).exists():
 with tarfile.open(archive) as t:t.extractall(cache,filter='data')
prefix=cache/'openssl-macos12';env={**os.environ,'MACOSX_DEPLOYMENT_TARGET':'12.0'}
with (cache/'openssl-build.log').open('w') as log:
 subprocess.run(['perl','Configure','darwin64-arm64-cc','shared','no-tests','--prefix='+str(prefix),'-mmacosx-version-min=12.0'],cwd=cache/name,env=env,stdout=log,stderr=log,check=True)
 subprocess.run(['make','-j8'],cwd=cache/name,env=env,stdout=log,stderr=log,check=True)
 subprocess.run(['make','install_sw'],cwd=cache/name,env=env,stdout=log,stderr=log,check=True)
shutil.copy2(cache/name/'LICENSE.txt',prefix/'LICENSE.txt')
print('Built private macOS 12 OpenSSL prefix:',prefix)
