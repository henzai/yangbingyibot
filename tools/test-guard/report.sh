#!/usr/bin/env bash
# Run the guard on a pull request and publish the `test-guard` commit status.
# Env: GH_TOKEN, GITHUB_REPOSITORY, NUMBER, RUN_URL, HEAD_SHA (default: PR head)
set -euo pipefail
: "${NUMBER:?Pull request number is required}"
repo=repos/$GITHUB_REPOSITORY
sha=${HEAD_SHA:-$(gh api "$repo/pulls/$NUMBER" --jq .head.sha)}

publish() {
	gh api "$repo/statuses/$sha" -f state="$1" -f context=test-guard \
		-f description="$2" -f target_url="$RUN_URL" --silent
	echo "$1: $2"
}

git fetch --quiet origin "refs/pull/$NUMBER/head"
# Anyone with write access can edit the owner's comments, so edited ones do not
# count. The pattern allows only hexadecimal names, which are safe unquoted.
approvals=$(gh api --paginate "$repo/issues/$NUMBER/comments" --jq "
	.[] | select(.user.login == \"${GITHUB_REPOSITORY%%/*}\")
	| select(.created_at == .updated_at) | .body
	| capture(\"^/approve-test-change (?<sha>[0-9a-f]{7,40})\\\\s*\$\").sha")
status=0
# shellcheck disable=SC2086
report=$(node "$(dirname "$0")/guard.ts" HEAD "$sha" $approvals) || status=$?
echo "$report" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"

case "$status" in
0) publish success "テストを弱める変更なし" ;;
2) publish failure "テストを弱める可能性あり。詳細を確認してください" ;;
3) publish success "テストの削減を承認済み" ;;
*)
	publish error "検査を実行できませんでした"
	exit 1
	;;
esac
