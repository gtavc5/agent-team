export const inspectTomllib = String.raw`import sys
import tomllib

config_path = sys.argv[1]
targets = sys.argv[2:]
with open(config_path, "rb") as f:
    config = tomllib.load(f)

has_auth = isinstance(config.get("auth"), dict)
server = config.get("server")
restart = server.get("restart_command") if isinstance(server, dict) else None
if restart is None:
    restart_state = "missing"
elif isinstance(restart, list) and any(target in restart for target in targets):
    restart_state = "current"
else:
    restart_state = "stale"
JS_WS = " \t\n\r\v\f\xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
user = config.get("user")
language = user.get("language") if isinstance(user, dict) else None
has_user_language = isinstance(language, str) and bool(language.strip(JS_WS))

print("yes" if has_auth else "no", restart_state, "yes" if has_user_language else "no")`;
