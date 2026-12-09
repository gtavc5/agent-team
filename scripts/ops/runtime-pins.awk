# Handle the explicit [runtime] table without reserializing the rest of config.toml.
# Scan strings and arrays so table-like text in their contents stays untouched.
function scan(s,    i, ch, end) {
  end = length(s) + 1
  for (i = 1; i < end; i++) {
    ch = substr(s, i, 1)
    if (quote != "") {
      if (ch == "\\" && quote == "\"") i++
      else if (ch == quote && (!multi || substr(s, i, 3) == quote quote quote)) {
        if (multi) {
          i += 2
          while (substr(s, i + 1, 1) == quote) i++
        }
        quote = ""
        multi = 0
      }
    } else if (ch == "#") return i - 1
    else if (ch == "\"" || ch == "\047") {
      quote = ch
      if (substr(s, i, 3) == ch ch ch) { multi = 1; i += 2 }
    } else if (ch == "[") depth++
    else if (ch == "]") depth--
  }
  if (!multi) quote = ""
  return end - 1
}
function invalid() { bad = 1; exit 1 }
function string_value(s,    q, out, i, ch) {
  q = substr(s, 1, 1)
  if (length(s) < 2) invalid()
  if ((q != "\"" && q != "\047") || substr(s, length(s), 1) != q) invalid()
  for (i = 2; i < length(s); i++) {
    ch = substr(s, i, 1)
    if (ch == q) invalid()
    if (q == "\"" && ch == "\\") {
      ch = substr(s, ++i, 1)
      if ((ch != "\\" && ch != q) || i == length(s)) invalid()
    }
    out = out ch
  }
  return out
}
function encoded(value,    out, i, ch) {
  out = "\""
  for (i = 1; i <= length(value); i++) {
    ch = substr(value, i, 1)
    if (ch == "\\" || ch == "\"") out = out "\\"
    out = out ch
  }
  return out "\""
}
function add_pins(    i, key) {
  for (i = 1; i <= 3; i++) {
    key = keys[i]
    if (!(key in seen)) print key " = " encoded(pins[key]) cr
  }
}
BEGIN {
  keys[1] = "node"; keys[2] = "npm"; keys[3] = "pi"
  pins["node"] = ENVIRON["YAAT_NODE_BIN"]
  pins["npm"] = ENVIRON["YAAT_NPM_BIN"]
  pins["pi"] = ENVIRON["YAAT_PI_BIN"]
}
{
  top = !multi && depth == 0
  end = scan($0)
  line = substr($0, 1, end)
  if (NR == 1) cr = (/\r$/ ? "\r" : "")
  if (top && line ~ /^[[:blank:]]*\[/) {
    if (in_runtime && write) add_pins()
    in_runtime = line ~ /^[[:blank:]]*\[[[:blank:]]*(runtime|"runtime"|\047runtime\047)[[:blank:]]*\][[:space:]]*$/
    if (in_runtime) {
      if (table++) invalid()
    } else if (line ~ /^[[:blank:]]*\[\[?[[:blank:]]*(runtime|"runtime"|\047runtime\047)[[:blank:]]*(\.|\])/) invalid()
    header = 1
  } else if (top && in_runtime && line !~ /^[[:space:]]*$/) {
    if (!match(line, /^[[:blank:]]*(node|npm|pi|"node"|"npm"|"pi"|\047node\047|\047npm\047|\047pi\047)[[:blank:]]*=[[:blank:]]*/)) invalid()
    start = RLENGTH
    key = substr(line, 1, start)
    sub(/=.*/, "", key)
    gsub(/[[:blank:]"\047]/, "", key)
    if (key in seen) invalid()
    count++
    token = substr(line, start + 1)
    sub(/[[:space:]]+$/, "", token)
    if (!write) {
      seen[key] = string_value(token)
      if (seen[key] !~ /^\//) invalid()
    }
    else {
      if (multi || depth != 0 || token == "") invalid()
      seen[key] = 1
      $0 = substr($0, 1, start) encoded(pins[key]) substr($0, start + length(token) + 1)
    }
  } else if (top && !header && line ~ /^[[:blank:]]*(runtime|"runtime"|\047runtime\047)[[:blank:]]*(\.|=)/) invalid()
  if (write) print $0
}
END {
  if (bad || (write && (multi || depth != 0))) exit 1
  if (write) {
    if (!table) print cr "\n[runtime]" cr
    if (!table || in_runtime) add_pins()
  } else if (count) {
    if (count != 3) exit 1
    for (i = 1; i <= 3; i++) print seen[keys[i]]
  }
}
