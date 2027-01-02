#!/usr/bin/env bash
# Make Git in this clone (and its worktrees) authenticate as the GitHub App.
# The helper is copied so that it works from any branch.
set -euo pipefail
directory=$HOME/.config/yangbingyibot-ai
cp "$(dirname "$0")/token.ts" "$directory/token.ts"
key=credential.https://github.com.helper
git config --local --unset-all "$key" || true
# The empty value discards the owner's helpers, such as the macOS keychain.
git config --local --add "$key" ""
git config --local --add "$key" "!node --no-warnings '$directory/token.ts' credential"
echo "Git now authenticates as yangbingyibot-ai[bot] in this clone."
