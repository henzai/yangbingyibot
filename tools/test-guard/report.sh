#!/usr/bin/env bash
# Only this step receives the GitHub token. The reviewer cannot write statuses.
set -euo pipefail
: "${NUMBER:?Pull request number is required}"
repo=repos/$GITHUB_REPOSITORY

publish() {
	gh api "$repo/statuses/$sha" -f state="$1" -f context=test-guard \
		-f description="$2" -f target_url="$RUN_URL" --silent
	echo "$1: $2"
}

if [[ ${1:-} == finish ]]; then
	sha=${HEAD_SHA:?}
	case "${VERDICT:-}" in
	approve) publish success "AI審査でテストの保護を確認" ;;
	reject) publish failure "AI審査で保護を確認できません。実行概要を確認してください" ;;
	*) publish error "AI審査を完了できませんでした。再実行または手動確認が必要です" ;;
	esac
	exit 0
fi

pr=$(gh api "$repo/pulls/$NUMBER")
sha=$(jq -er '.head.sha' <<<"$pr")
# A later push has its own run. Never apply a verdict to a different head.
if [[ -n ${HEAD_SHA:-} && $HEAD_SHA != "$sha" ]]; then exit 0; fi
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
# Filenames can contain workflow commands or Markdown.
printf '%s\n' "$report" | sed 's/^/    /' >> "$GITHUB_STEP_SUMMARY"

case "$status" in
0) publish success "テストを弱める変更なし" ;;
2)
	# An unrelated approval comment must not overwrite an existing AI verdict.
	if [[ $GITHUB_EVENT_NAME == issue_comment ]]; then exit 0; fi
	if jq -e --arg repo "$GITHUB_REPOSITORY" '
		.head.repo.full_name == $repo and .base.ref == "main" and
		(.user.login == ($repo | split("/")[0]) or
		 .user.login == "yangbingyibot-ai[bot]" or
		 .user.login == "renovate[bot]" or .user.login == "github-actions[bot]")
	' <<<"$pr" >/dev/null; then
		publish pending "テスト変更をAIが審査中"
		printf '%s\n' "$report" > "$RUNNER_TEMP/findings.txt"
		echo "review=true" >> "$GITHUB_OUTPUT"
	else
		publish failure "AI審査対象外。テスト変更の確認が必要です"
	fi
	;;
3) publish success "テストの削減を承認済み" ;;
*)
	publish error "検査を実行できませんでした"
	exit 1
	;;
esac
