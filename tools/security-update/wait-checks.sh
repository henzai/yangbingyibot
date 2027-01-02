#!/usr/bin/env bash
# Wait until every named GitHub Actions check or commit status succeeds.
# Usage: wait-checks.sh <sha> <check-name>...
# Env: GH_TOKEN, GITHUB_REPOSITORY, ATTEMPTS (default 80), INTERVAL (default 15s)
set -euo pipefail
sha=$1
shift

for ((i = 1; i <= ${ATTEMPTS:-80}; i++)); do
	# A failed request is retried; it must never count as success.
	if runs=$(gh api "repos/$GITHUB_REPOSITORY/commits/$sha/check-runs?per_page=100" \
		--jq '.check_runs[] | select(.app.slug == "github-actions") | "\(.name)=\(.conclusion // "pending")"') &&
		statuses=$(gh api "repos/$GITHUB_REPOSITORY/commits/$sha/status?per_page=100" \
			--jq '.statuses[] | "\(.context)=\(.state)"'); then
		runs+=$'\n'$statuses
		pending=0
		for name in "$@"; do
			result=$(grep "^$name=" <<<"$runs" || true)
			case "$result" in
			"$name=success") ;;
			"" | *"=pending"*) pending=1 ;;
			*)
				echo "::error::Check did not succeed: $result"
				exit 1
				;;
			esac
		done
		if ((pending == 0)); then
			echo "All checks succeeded: $*"
			exit 0
		fi
	fi
	sleep "${INTERVAL:-15}"
done
echo "::error::Timed out waiting for: $*"
exit 1
