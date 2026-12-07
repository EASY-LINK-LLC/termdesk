# Called under the account administration lock, with validated user, uid and namespace.
base=/etc/termdesk-sudo/$user
work=$(mktemp -d "$base/.keys.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
cp -p "$base/signers" "$work/signers"
while IFS= read -r key; do
  if grep -Fxq -- "$user $key" "$work/signers"; then continue; fi
  hash=$(printf '%s' "$key" | sha256sum)
  file="key-${hash%% *}.pub"
  printf '%s\n' "$key" > "$work/$file"
  chmod 644 "$work/$file"
  mv -f "$work/$file" "$base/$file"
  printf '%s %s\n' "$user" "$key" >> "$work/signers"
done
mv -f "$work/signers" "$base/signers"
