import os
import subprocess
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path

from greenlane.lightspeed_batch import Git, Refusal, Source, construct, proof_key, verify_batch, digest


class BatchTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.repo = Path(self.tmp.name)
        self.git('init', '-q', '-b', 'main')
        self.git('config', 'user.name', 'Test')
        self.git('config', 'user.email', 'test@example.invalid')
        self.write('app/a.txt', 'old a')
        self.write('app/b.txt', 'old b')
        self.write('app/c.txt', 'old c')
        self.git('add', '.')
        self.git('commit', '-qm', 'base')
        self.base = self.git('rev-parse', 'HEAD')

    def git(self, *args):
        return subprocess.check_output(['git', '-C', str(self.repo), *args], stderr=subprocess.PIPE, text=True).strip()

    def write(self, path, contents):
        f = self.repo / path
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(contents)

    def source(self, n, paths, *, base=None):
        base = base or self.base
        self.git('checkout', '-q', '--detach', base)
        for path, contents in paths.items():
            if contents is None:
                (self.repo / path).unlink()
            else:
                self.write(path, contents)
        self.git('add', '-A')
        self.git('commit', '-qm', f'work {n}\n\nClaim: owner/repo#{n}\nAgent: worker-{n}')
        head = self.git('rev-parse', 'HEAD')
        self.git('branch', f'work-{n}', head)
        self.git('checkout', '-q', 'main')
        return Source(head, base, f'owner/repo#{n}', f'worker-{n}', f'{n:064x}')

    def refusal(self, code, *args, **kwargs):
        with self.assertRaisesRegex(Refusal, '^' + code + ':'):
            construct(self.repo, *args, **kwargs)

    def test_exact_combined_tree(self):
        a = self.source(1, {'app/a.txt': 'new a'})
        b = self.source(2, {'app/b.txt': 'new b'})
        out = construct(self.repo, self.base, [a, b])
        self.assertEqual(self.git('show', f'{out.head}:app/a.txt'), 'new a')
        self.assertEqual(self.git('show', f'{out.head}:app/b.txt'), 'new b')
        self.assertEqual(self.git('show', f'{out.head}:app/c.txt'), 'old c')
        self.assertEqual(Git(self.repo).tree(out.head), out.tree)
        self.assertEqual(self.git('rev-parse', 'main'), self.base)
        self.assertEqual(self.git('rev-parse', 'work-1'), a.head)

    def test_deterministic_manifest_and_objects(self):
        a = self.source(1, {'app/a.txt': 'one'})
        b = self.source(2, {'app/b.txt': 'two'})
        self.assertEqual(construct(self.repo, self.base, [a,b]), construct(self.repo, self.base, [a,b]))

    def test_stale_disjoint_source_reconstructed(self):
        a = self.source(1, {'app/a.txt': 'one'})
        self.write('app/b.txt', 'main change')
        self.git('commit', '-qam', 'new main')
        main = self.git('rev-parse', 'main')
        out = construct(self.repo, main, [a])
        self.assertEqual(self.git('show', f'{out.head}:app/b.txt'), 'main change')
        self.assertEqual(self.git('show', f'{out.head}:app/a.txt'), 'one')

    def test_stale_overlapping_source_refused(self):
        a = self.source(1, {'app/a.txt': 'one'})
        self.write('app/a.txt', 'main change')
        self.git('commit', '-qam', 'new main')
        self.refusal('BASE_CHANGED_TOUCHED_PATH', self.git('rev-parse','main'), [a])

    def test_overlapping_sources_refused_even_equal_bytes(self):
        a = self.source(1, {'app/a.txt': 'one'})
        b = self.source(2, {'app/a.txt': 'one'})
        self.refusal('MEMBER_PATH_COLLISION', self.base, [a,b])

    def test_duplicate_source_refused(self):
        a = self.source(1, {'app/a.txt': 'one'})
        self.refusal('DUPLICATE_SOURCE', self.base, [a,a])

    def test_duplicate_claim_refused(self):
        a = self.source(1, {'app/a.txt': 'one'})
        b = self.source(2, {'app/b.txt': 'two'})
        self.refusal('DUPLICATE_CLAIM', self.base, [a,replace(b,claim=a.claim)])

    def test_guarded_paths(self):
        for n,path in enumerate(['.github/workflows/test.yml','bin/a','AGENTS.md','docs/scheduling/CLOCKS.md','platform/lightspeed-promoter/a'],1):
            with self.subTest(path=path):
                a = self.source(n, {path: 'protected'})
                self.refusal('GUARDED_PATH', self.base, [a])

    def test_extra_guarded_path(self):
        a = self.source(1, {'app/a.txt': 'one'})
        self.refusal('GUARDED_PATH', self.base, [a], extra_guarded=['app'])

    def test_rename_out_of_guarded_path_refused(self):
        self.write('bin/gate', 'gate')
        self.git('add','.')
        self.git('commit','-qm','add protected file')
        base = self.git('rev-parse','main')
        a = self.source(1, {'bin/gate':None, 'app/gate':'gate'},base=base)
        self.refusal('GUARDED_PATH',base,[a])

    def test_deletion_and_addition(self):
        a = self.source(1, {'app/a.txt':None, 'app/new file':'added'})
        out = construct(self.repo, self.base, [a])
        self.assertEqual(self.git('show',f'{out.head}:app/new file'),'added')
        self.assertNotIn('app/a.txt',self.git('ls-tree','-r','--name-only',out.head))

    def test_symlink_refused(self):
        os.symlink('/etc/passwd', self.repo/'app'/'link')
        self.git('add','.')
        self.git('commit','-qm','link')
        a = Source(self.git('rev-parse','HEAD'),self.base,'#1','worker','1'*64)
        self.refusal('UNSUPPORTED_FILE_MODE',self.base,[a])

    def test_forged_base(self):
        a = self.source(1, {'app/a.txt': 'one'})
        b = self.source(2, {'app/b.txt': 'two'})
        self.refusal('UNRELATED_BASE',self.base,[replace(a,base=b.head)])

    def test_injection_in_agent_or_claim(self):
        a = self.source(1, {'app/a.txt':'one'})
        for s in [replace(a,agent='x\nAgent: y'),replace(a,claim='#1\nX-Idp-Signed: yes')]:
            self.refusal('INVALID_PROVENANCE',self.base,[s])

    def test_malformed_digest(self):
        a = self.source(1, {'app/a.txt':'one'})
        self.refusal('INVALID_DIGEST',self.base,[replace(a,admission_sha256='fake')])

    def test_empty_and_oversize(self):
        self.refusal('BATCH_SIZE',self.base,[])
        a = self.source(1, {'app/a.txt':'one'})
        b = self.source(2, {'app/b.txt':'two'})
        self.refusal('BATCH_SIZE',self.base,[a,b],max_members=1)
        self.refusal('INVALID_BATCH_LIMIT',self.base,[a],max_members=1000)

    def test_dirty_worktree_and_index_preserved(self):
        a = self.source(1, {'app/a.txt':'one'})
        self.write('app/c.txt','staged');self.git('add','app/c.txt')
        self.write('app/c.txt','unstaged')
        before = self.git('status','--porcelain')
        construct(self.repo,self.base,[a])
        self.assertEqual(self.git('status','--porcelain'),before)
        self.assertEqual((self.repo/'app/c.txt').read_text(),'unstaged')
        self.assertEqual(self.git('show',':app/c.txt'),'staged')

    def test_no_forged_seals(self):
        a = self.source(1, {'app/a.txt':'one'})
        out = construct(self.repo,self.base,[a])
        msg = self.git('log','-1','--format=%B',out.head)
        self.assertIn('Greenlane-Head: '+a.head,msg)
        self.assertNotIn('X-Idp-Signed:',msg)
        self.assertNotIn('X-Founder-Passkey-Seal:',msg)

    def test_proof_cache_exact_inputs_only(self):
        a = self.source(1, {'app/a.txt':'one'})
        out = construct(self.repo,self.base,[a])
        keys = {k:'1'*64 for k in ('policy_sha256','toolchain_sha256','suite_sha256','environment_sha256','inputs_sha256')}
        key = proof_key(out,**keys)
        self.assertEqual(key,proof_key(out,**keys))
        for k in keys:
            self.assertNotEqual(key,proof_key(out,**(keys|{k:'2'*64})))
        with self.assertRaisesRegex(Refusal,'MANIFEST_MISMATCH'):
            proof_key(replace(out,tree='0'*40),**keys)

    def test_empty_source(self):
        self.refusal('EMPTY_SOURCE',self.base,[Source(self.base,self.base,'#1','a','1'*64)])

    def test_path_prefix_collision(self):
        a = self.source(1, {'new':'file'})
        b = self.source(2, {'new/child':'child'})
        self.refusal('MEMBER_PATH_COLLISION',self.base,[a,b])

    def test_independent_batch_readback(self):
        a = self.source(1, {'app/a.txt': 'one'})
        b = self.source(2, {'app/b.txt': 'two'})
        out = construct(self.repo, self.base, [a,b])
        verify_batch(self.repo,out,live_base=self.base,admitted_sources=[a,b])
        with self.assertRaisesRegex(Refusal,'ADMISSION_CHANGED'):
            verify_batch(self.repo,out,live_base=self.base,admitted_sources=[a])
        with self.assertRaisesRegex(Refusal,'STALE_BATCH_BASE'):
            verify_batch(self.repo,out,live_base=a.head,admitted_sources=[a,b])
        with self.assertRaisesRegex(Refusal,'GUARDED_PATH'):
            verify_batch(self.repo,out,live_base=self.base,admitted_sources=[a,b],extra_guarded=['app'])

    def test_rehashed_false_tree_not_accepted(self):
        a = self.source(1, {'app/a.txt': 'one'})
        out = construct(self.repo,self.base,[a])
        bad = replace(out,tree='1'*40)
        bad = replace(bad,manifest_sha256=digest(bad.statement()))
        with self.assertRaisesRegex(Refusal,'BATCH_TIP_MISMATCH'):
            verify_batch(self.repo,bad,live_base=self.base,admitted_sources=[a])

    def test_rehashed_false_member_delta_not_accepted(self):
        a = self.source(1, {'app/a.txt': 'one'})
        out = construct(self.repo,self.base,[a])
        bad = replace(out,members=(replace(out.members[0],paths=('app/b.txt',)),))
        bad = replace(bad,manifest_sha256=digest(bad.statement()))
        with self.assertRaisesRegex(Refusal,'MEMBER_DELTA_MISMATCH'):
            verify_batch(self.repo,bad,live_base=self.base,admitted_sources=[a])

if __name__ == '__main__':
    unittest.main()
