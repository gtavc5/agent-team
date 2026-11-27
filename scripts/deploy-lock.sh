# Source from a deploy script. The caller retains fd 9 across exec; never unlink
# the lock file. flock(2) locks the open file description, not the Perl process.
deploy_lock() {
  local control="$REPO_DIR/.yaat" lock="$REPO_DIR/.yaat/deploy.lock" previous_umask
  (umask 077; [ ! -L "$control" ] && mkdir -p -- "$control" && chmod 700 -- "$control") || return 1
  [ ! -L "$lock" ] && { [ ! -e "$lock" ] || [ -f "$lock" ]; } || return 1
  previous_umask=$(umask)
  umask 077
  if ! exec 9>>"$lock"; then umask "$previous_umask"; return 1; fi
  umask "$previous_umask"
  chmod 600 -- "$lock" || return 1
  case "$(uname -s)" in
    Darwin) /usr/bin/perl -MFcntl=:flock -e 'open(my $fd, ">&=9") or die $!; flock($fd, LOCK_EX | LOCK_NB) or exit 1' ;;
    Linux) flock -n 9 ;;
    *) return 1 ;;
  esac
}
