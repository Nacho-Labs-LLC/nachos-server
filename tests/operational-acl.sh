#!/usr/bin/env bash
# Trusted host tools only: never install these in the shell-less HTTP image.
set -euo pipefail
root=${1:?supply disposable fixture parent}
fixture=$(mktemp -d "$root/nachos-acl-XXXXXXXX")
trap 'rm -rf -- "$fixture"' EXIT
printf 'private backup fixture\n' > "$fixture/original"
setfacl -m u:12345:r-- "$fixture/original"
getfacl --omit-header --numeric "$fixture/original" > "$fixture/expected"
grep -q '^user:12345:r--$' "$fixture/expected"
check_acl() {
  getfacl --omit-header --numeric "$1" > "$fixture/actual"
  cmp "$fixture/expected" "$fixture/actual"
}
cp --preserve=all "$fixture/original" "$fixture/copy"
check_acl "$fixture/copy"
mv "$fixture/copy" "$fixture/moved"
check_acl "$fixture/moved"
tar --acls --xattrs -cf "$fixture/backup.tar" -C "$fixture" moved
mkdir "$fixture/restored"
tar --acls --xattrs -xf "$fixture/backup.tar" -C "$fixture/restored"
check_acl "$fixture/restored/moved"
sed -i 's/private/private/' "$fixture/restored/moved"
check_acl "$fixture/restored/moved"
check_acl "$fixture/original"
cmp "$fixture/original" "$fixture/restored/moved"
printf 'Named user12345 ACL cp/mv/tar raw backup-fresh-restore/sed and original rollback bytes/ACL PASS\n'
