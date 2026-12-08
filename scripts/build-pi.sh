#!/usr/bin/env bash
# Build pi from source with the patches in ../patches applied.
#
#   scripts/build-pi.sh [--version v1.8.0] [--platform linux-x64] [--out ./build] [--test]
#
# Platforms: linux-x64 linux-arm64 darwin-arm64 darwin-x64 windows-x64 windows-arm64
# Needs: git, node >= 22, npm, bun (cross-compiles every platform from any host).
set -euo pipefail

VERSION=v1.8.0
PLATFORM=linux-x64
OUT="$(pwd)/build"
RUN_TESTS=false
while [[ $# -gt 0 ]]; do
	case $1 in
		--version) VERSION=$2; shift 2 ;;
		--platform) PLATFORM=$2; shift 2 ;;
		--out) OUT=$2; shift 2 ;;
		--test) RUN_TESTS=true; shift ;;
		*) echo "unknown option $1"; exit 1 ;;
	esac
done
[[ "$OUT" = /* ]] || OUT="$(pwd)/$OUT"

HERE="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

echo "==> Cloning pi $VERSION"
git clone -q --depth 1 --branch "$VERSION" https://github.com/earendil-works/pi.git "$WORK/pi"
cd "$WORK/pi"

for patch in "$HERE"/patches/pi-"${VERSION#v}"-*.patch; do
	[[ -e "$patch" ]] || { echo "no patches for $VERSION in $HERE/patches"; exit 1; }
	echo "==> Applying $(basename "$patch")"
	git apply "$patch"
done

echo "==> Installing dependencies"
npm ci --ignore-scripts --no-audit --no-fund >/dev/null

echo "==> Building packages"
npm run build >/dev/null

if $RUN_TESTS; then
	echo "==> Running session-manager tests"
	(cd packages/coding-agent && npx vitest --run test/session-manager)
fi

echo "==> Compiling $PLATFORM binary"
./scripts/build-binaries.sh --skip-install --skip-build --platform "$PLATFORM" --out "$OUT" >/dev/null

if [[ "$PLATFORM" == darwin-* && "$(uname)" == Darwin ]]; then
	# Bun's compiled binaries need an ad-hoc signature on Apple Silicon or macOS kills them (exit 137).
	codesign --force --sign - "$OUT/$PLATFORM/pi" 2>/dev/null || true
fi

echo "==> Done"
ls -la "$OUT"/pi-"$PLATFORM".*
echo "Unpack: tar -xzf pi-$PLATFORM.tar.gz  (keep the pi binary next to its asset folders)"
