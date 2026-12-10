"""The remote helper is exercised against temporary files only."""
import base64
import contextlib
import hashlib
import io
import json
import os
import pathlib
import runpy
import subprocess
import tempfile
import unittest

helper = runpy.run_path(str(pathlib.Path(__file__).parents[1] / 'src/main/account-keys.py'))


class AccountKeys(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = pathlib.Path(self.temp.name)
        self.path = self.root / 'authorized_keys'
        self.keys = []
        for i in range(3):
            f = self.root / str(i)
            subprocess.run(['ssh-keygen','-q','-t','ed25519','-N','','-f',str(f)], check=True)
            self.keys.append(' '.join(f.with_suffix('.pub').read_text().split()[:2]))
        self.fps = ['SHA256:'+base64.b64encode(hashlib.sha256(base64.b64decode(k.split()[1])).digest()).decode().rstrip('=') for k in self.keys]
        self.path.write_text('# keep\n'+self.keys[0]+' first\n'+self.keys[1]+' spare\n')
        self.path.chmod(0o600)

    def read(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            helper['login_file']('list', str(self.path), {})
        return json.loads(out.getvalue())

    def plan(self, remove=(), add=()):
        return dict(revision=self.read()['revision'], remove=list(remove), add=list(add))

    def test_add_and_revoke_with_exact_fingerprints(self):
        before = self.path.read_bytes()
        plan = self.plan(self.fps[:1], self.keys[2:])
        helper['login_file']('check', str(self.path), plan)
        self.assertEqual(self.path.read_bytes(), before)
        helper['login_file']('apply', str(self.path), plan)
        self.assertEqual(self.path.read_text(),'# keep\n'+self.keys[1]+' spare\n'+self.keys[2]+'\n')
        self.assertEqual([r['fingerprint'] for r in self.read()['keys']],self.fps[1:])
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)

    def test_stale_or_last_original_fails_without_writing(self):
        with self.assertRaises(SystemExit) as last:
            helper['login_file']('apply', str(self.path), self.plan(self.fps[:2], self.keys[2:]))
        self.assertEqual(last.exception.code,37)
        p = self.plan(self.fps[:1])
        with self.path.open('a') as f: f.write('# concurrent edit\n')
        before=self.path.read_bytes()
        with self.assertRaises(SystemExit) as stale: helper['login_file']('apply', str(self.path), p)
        self.assertEqual(stale.exception.code,36)
        self.assertEqual(self.path.read_bytes(),before)

    def test_restricted_and_duplicate_keys(self):
        with self.path.open('a') as f: f.write('command="echo a b",no-pty '+self.keys[0]+' restricted\n')
        s=self.read()
        self.assertEqual(len(s['keys']),2)
        self.assertTrue(s['keys'][0]['restricted'])
        for p in (self.plan(self.fps[:1]),self.plan(add=self.keys[:1])):
            with self.assertRaises(SystemExit): helper['login_file']('apply',str(self.path),p)

    def test_signers_keep_other_entries_and_last_admin(self):
        path=self.root/'signers'
        path.write_text(''.join('devops '+k+'\n' for k in self.keys))
        helper['revoke_signers'](str(path),'devops',self.fps[:1])
        before=path.read_bytes()
        self.assertEqual(before.decode(),''.join('devops '+k+'\n' for k in self.keys[1:]))
        with self.assertRaises(SystemExit) as last: helper['revoke_signers'](str(path),'devops',self.fps[1:])
        self.assertEqual(last.exception.code,38)
        self.assertEqual(path.read_bytes(),before)

    def test_first_key_and_symlink(self):
        self.path.unlink()
        helper['login_file']('apply',str(self.path),self.plan(add=self.keys[:1]))
        self.assertEqual(self.read()['keys'][0]['fingerprint'],self.fps[0])
        target=self.path.rename(self.root/'original')
        os.symlink(target,self.path)
        with self.assertRaises(OSError): self.read()

if __name__ == '__main__':
    unittest.main()
