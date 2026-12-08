#!/usr/bin/env python3
"""Run with trusted host ACL tools, not inside the shell-less application image.
Only creates and removes its own temporary fixture under the supplied directory.
"""
import argparse,pathlib,subprocess,tempfile
p=argparse.ArgumentParser();p.add_argument('--fixture-root',required=True);a=p.parse_args()
def run(*args):return subprocess.check_output(args,text=True)
with tempfile.TemporaryDirectory(prefix='nachos-acl-',dir=a.fixture_root) as d:
 root=pathlib.Path(d); original=root/'original';original.write_text('private backup fixture\n')
 run('setfacl','-m','u:12345:r--',str(original))
 def acl(path):return run('getfacl','--omit-header','--numeric',str(path))
 expected=acl(original);assert 'user:12345:r--' in expected
 copied=root/'copy';run('cp','--preserve=all',str(original),str(copied));assert acl(copied)==expected
 moved=root/'moved';run('mv',str(copied),str(moved));assert acl(moved)==expected
 archive=root/'fixture.tar';run('tar','--acls','--xattrs','-cf',str(archive),'-C',str(root),'moved')
 restored=root/'restored';restored.mkdir();run('tar','--acls','--xattrs','-xf',str(archive),'-C',str(restored));assert acl(restored/'moved')==expected
 run('sed','-i','s/private/private/',str(restored/'moved'));assert acl(restored/'moved')==expected
 assert original.read_bytes()==b'private backup fixture\n' and acl(original)==expected
 print('Named user12345 ACL cp/mv/tar backup-fresh-restore/sed and original rollback bytes/ACL PASS')
