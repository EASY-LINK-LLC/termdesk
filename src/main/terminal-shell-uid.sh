# OpenSSH starts this non-PTY exec and the login PTY on the same connection.
set -eu
export LC_ALL=C PATH=/usr/bin:/bin
proc=/proc
awk -v proc="$proc" -v parent="$PPID" '
  BEGIN {
    for (i=1; i<ARGC; i++) {
      file=ARGV[i]
      readStat=(getline row < file)
      close(file)
      if (readStat != 1) continue
      # comm is parenthesized and may contain spaces or closing parentheses.
      fields=row
      sub(/^.*\) /, "", fields)
      split(fields, stat, " ")
      pid=row
      sub(/ .*/, "", pid)
      ppid[pid]=stat[2]; sid[pid]=stat[4]; tty[pid]=stat[5]
      group[pid]=stat[3]; foreground[pid]=stat[6]
      comm=row
      sub(/^[0-9]+ \(/, "", comm)
      sub(/\) [^)]*$/, "", comm)
      name[pid]=comm
      if (ppid[pid] == parent && pid == sid[pid] && tty[pid] != 0) {
        login=pid; terminals++
      }
    }
    if (terminals != 1 || foreground[login] <= 0) exit 1
    for (pid in ppid) {
      if (sid[pid] == login && tty[pid] == tty[login] && group[pid] == foreground[login]) {
        if (name[pid] ~ /^(ssh|mosh-client|telnet|rlogin)$/) { print "nested-ssh"; exit }
        if (name[pid] ~ /^(tmux(: client)?|screen|SCREEN|sshpass|expect|script)$/) opaque=1
        member[pid]=1; hasChild[ppid[pid]]=1
      }
    }
    # With sudo use_pty the interactive shell owns another tty. Only
    # include its foreground process group while sudo itself is foreground.
    for (pid in ppid) {
      if (sid[pid] == login || tty[pid]==0 || group[pid]!=foreground[pid]) continue
      ancestor=ppid[pid]
      for (depth=0; depth<64 && ancestor in ppid; depth++) {
        if (ancestor in member && name[ancestor] ~ /^(sudo|su)$/) {
          if (name[pid] ~ /^(ssh|mosh-client|telnet|rlogin)$/) { print "nested-ssh"; exit }
          if (name[pid] ~ /^(tmux(: client)?|screen|SCREEN|sshpass|expect|script)$/) opaque=1
          member[pid]=1; hasChild[ancestor]=1; hasChild[ppid[pid]]=1
          break
        }
        ancestor=ppid[ancestor]
      }
    }
    for (pid in member) if (!(pid in hasChild)) { leaf=pid; leaves++ }
    if (!leaves) exit 1
    if (leaves > 1) { print (opaque ? "unverified" : "busy"); exit }
    # su can already be setuid-root while still asking for a password.
    if (name[leaf] !~ /^-?(sh|bash|dash|ash|zsh|fish|ksh|ksh93|mksh|csh|tcsh)$/) {
      print (opaque ? "unverified" : "busy"); exit
    }
    status=proc "/" leaf "/status"
    while ((getline line < status) > 0) {
      split(line, field, " ")
      if (field[1] == "Uid:" && field[3] ~ /^[0-9]+$/) { print field[3]; exit }
    }
    exit 1
  }
' "$proc"/[0-9]*/stat
