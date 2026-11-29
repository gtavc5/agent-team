# Source from a deploy script. The caller retains fd 9 across exec; never unlink
# the lock file. flock(2) locks the open file description, not the Perl process.
deploy_lock() {
  local control="$REPO_DIR/.yaat" lock="$REPO_DIR/.yaat/deploy.lock" previous_umask
  (umask 077; [ ! -L "$control" ] && mkdir -p -- "$control") || return 1
  [ ! -L "$lock" ] && { [ ! -e "$lock" ] || [ -f "$lock" ]; } || return 1
  previous_umask=$(umask)
  umask 077
  if ! exec 9>>"$lock"; then umask "$previous_umask"; return 1; fi
  umask "$previous_umask"
  case "$(uname -s)" in
    Darwin) /usr/bin/perl -MFcntl=:flock -e 'open(my $fd, ">&=9") or die $!; flock($fd, LOCK_EX | LOCK_NB) or exit 1' ;;
    Linux) flock -n 9 ;;
    *) return 1 ;;
  esac || return 1
  chmod 700 -- "$control" && chmod 600 -- "$lock"
}

# Inspect even a dangling journal link; never treat unreadable recovery state
# as permission to start another job. Diagnosis does not create job directories.
deploy_check_journal() {
  local journal="$REPO_DIR/.yaat/releases/transaction.json"
  if [ -e "$journal" ] || [ -L "$journal" ]; then
    if runtime_load_pins "$BASE_DIR" && runtime_require_node; then
      "$YAAT_NODE_BIN" "$REPO_DIR/scripts/deploy-controller.mjs" transaction "$REPO_DIR" || return 1
    fi
    echo 'Unresolved cutover: manually inspect transaction.json, current, and the target unit before recovery' >&2
    return 1
  fi
}

deploy_lock_checked() {
  if ! deploy_lock; then
    deploy_check_journal || return 1
    echo 'Another deploy holds the release lock' >&2
    return 1
  fi
  deploy_check_journal
}

deploy_require_unstaged() {
  if [ -L "$REPO_DIR/.yaat/releases/current" ]; then
    echo 'For staged releases use deploy-deferred --when-idle --timeout <seconds>, or deploy --offline in an authorized maintenance window' >&2
    return 1
  fi
}
