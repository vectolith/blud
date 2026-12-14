#!/usr/bin/env bash
# Assert that a blud.cpp build produced a real library for the machine it was
# compiled for, that the engine's symbols are in it, and that a program linked
# against it carries those symbols instead of leaving them dangling.
#
# usage: check-engine-build.sh <build-dir> <expected-machine-regex> <llvm-bin-dir|host> [smoke-binary]
#
# <expected-machine-regex> is matched against readelf's Machine line: AArch64
# for arm64-v8a, Advanced Micro Devices X86-64 for x86_64. Every check fails the
# script, and the workflow step with it, on its own.
set -euo pipefail

build_dir=${1:?usage: check-engine-build.sh <build-dir> <machine> <llvm-bin-dir|host> [smoke-binary]}
machine=${2:?missing the expected machine}
tools=${3:-host}
smoke=${4:-}

fail() {
  echo "::error::$*"
  exit 1
}

ok() {
  echo "ok   $*"
}

if [ "$tools" = "host" ]; then
  ar_tool=ar
  readelf_tool=$(command -v llvm-readelf || command -v readelf || true)
  nm_tool=$(command -v llvm-nm || command -v nm || true)
else
  ar_tool="$tools/llvm-ar"
  readelf_tool="$tools/llvm-readelf"
  nm_tool="$tools/llvm-nm"
fi

for tool in "$ar_tool" "$readelf_tool" "$nm_tool"; do
  if ! command -v "$tool" > /dev/null 2>&1 && [ ! -x "$tool" ]; then
    fail "missing tool: $tool"
  fi
done

archive="$build_dir/libblud.a"
[ -f "$archive" ] || fail "no libblud.a in $build_dir: the engine did not build"
size=$(stat -c %s "$archive")
[ "$size" -ge 102400 ] || fail "libblud.a is only $size bytes: an archive that small cannot hold the engine"
members=$("$ar_tool" t "$archive")
count=$(echo "$members" | grep -c . || true)
[ "$count" -ge 6 ] || fail "libblud.a holds $count objects: the engine's translation units are missing"
ok "libblud.a: $size bytes, $count objects"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

for member in $members; do
  "$ar_tool" p "$archive" "$member" > "$work/member.o"
  header=$("$readelf_tool" -h "$work/member.o" | grep -E 'Machine:' || true)
  [ -n "$header" ] || fail "object $member has no ELF header"
  if ! echo "$header" | grep -qE "$machine"; then
    fail "object $member is not $machine: $header"
  fi
done
ok "all $count objects in libblud.a are $machine"

if ! "$nm_tool" --defined-only --demangle "$archive" > "$work/defined.txt" 2>/dev/null; then
  fail "could not read the symbols of $archive"
fi
defined=$(grep -c . "$work/defined.txt" || true)
[ "$defined" -ge 50 ] || fail "only $defined defined symbols in libblud.a: the archive holds no engine code"

for symbol in \
  'blud::Runtime::start()' \
  'blud::Runtime::stop()' \
  'blud::Runtime::run(' \
  'blud::ToolRegistry::add(' \
  'blud::ToolRegistry::describe()' \
  'blud::parse_tool_output(' \
  'blud::inference::BludCpuProvider::generate(' ; do
  if ! grep -qF -- "$symbol" "$work/defined.txt"; then
    fail "libblud.a does not define $symbol"
  fi
done
ok "the engine symbols the mobile module calls are defined ($defined defined symbols in all)"

if [ -z "$smoke" ]; then
  echo "no smoke binary given: the archive checks are all that ran"
  exit 0
fi

[ -f "$smoke" ] || fail "no smoke binary at $smoke: the program did not link"
header=$("$readelf_tool" -h "$smoke" | grep -E 'Machine:' || true)
if ! echo "$header" | grep -qE "$machine"; then
  fail "the smoke binary at $smoke is not $machine: $header"
fi

if ! "$nm_tool" --demangle "$smoke" > "$work/smoke.txt" 2>/dev/null; then
  fail "could not read the symbols of $smoke"
fi
if ! grep -qF -- 'blud::Runtime::start()' "$work/smoke.txt"; then
  fail "the smoke binary does not contain blud::Runtime::start(): libblud.a was not linked in"
fi

"$nm_tool" --undefined-only --demangle "$smoke" > "$work/undefined.txt" 2>/dev/null || true
if grep -qF -- 'blud::' "$work/undefined.txt"; then
  grep -F -- 'blud::' "$work/undefined.txt" | head -n 5
  fail "the smoke binary left blud:: symbols unresolved"
fi
ok "the smoke program carries the engine and leaves nothing unresolved"
