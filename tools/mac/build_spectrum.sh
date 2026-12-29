#!/bin/sh
# Use the same source files for the native tests and the application bundle.
set -eu
dest=$1
shift
dir=$(cd "$(dirname "$0")" && pwd)
ebu="$dir/../vendor/libebur128"
clang -std=c11 -O2 -Wall -Wextra "$@" -I"$ebu" \
    "$dir/spectrum.c" "$dir/levels.c" "$dir/grids.c" \
    "$ebu/ebur128.c" "$ebu/ebur128/once.pthread.c" \
    -framework AudioToolbox -framework Accelerate -framework CoreFoundation -o "$dest"
