#!/usr/bin/env bash
# The AI never receives the GitHub token. Only publish for the triggering SHA.
set -euo pipefail
repo=repos/$GITHUB_REPOSITORY
sha=${HEAD_SHA:?}
guard=$(dirname "$0")/guard.ts

publish() {
	gh api "$repo/statuses/$sha" -f state="$1" -f context=test-guard \
		-f description="$2" -f target_url="$RUN_URL" --silent
	echo "$1: $2"
}

request_approval() {
	publish pending "$1。オーナーの承認待ち"
	echo "manual=true" >> "$GITHUB_OUTPUT"
	{
		printf '\n### PR #%s — `%s`\n\n' "$NUMBER" "$sha"
		echo "例外として承認する場合は Review deployments → test-guard-approval → Approve and deploy を選択してください。本番デプロイは行いません。"
	} >> "$GITHUB_STEP_SUMMARY"
}

# Environment names can be created implicitly without protection rules.
# A successful job alone is therefore not evidence of an owner approval.
owner_approved() {
	local reviews
	reviews=$(gh api "$repo/actions/runs/$1/approvals") || return 1
	jq -e --arg owner "${GITHUB_REPOSITORY%%/*}" '
		[.[] | select(any(.environments[]; .name == "test-guard-approval"))]
		| length == 1 and .[0].state == "approved" and .[0].user.login == $owner
	' <<<"$reviews" >/dev/null
}

# Reuse only successful Test Guard runs for this PR from main. The run name
# comes from the trusted workflow, never the PR title or a commit message.
previous_approval() {
	local runs candidates id commit
	runs=$(gh api "$repo/actions/workflows/test-guard.yml/runs?branch=main&event=workflow_run&status=success&per_page=100") || return 1
	candidates=$(jq -r --arg prefix "Test Guard PR #$NUMBER @ " '
		.workflow_runs[] | select(.display_title | startswith($prefix))
		| [.id, (.display_title | ltrimstr($prefix))] | @tsv
	' <<<"$runs") || return 1
	while read -r id commit; do
		[[ $id =~ ^[0-9]+$ && $commit =~ ^[0-9a-f]{40}$ ]] || continue
		if node "$guard" --is-approved HEAD "$sha" "$commit" && owner_approved "$id"; then
			return 0
		fi
	done <<<"$candidates"
	return 1
}

# Fork events can have no associated PR in the workflow_run payload.
if [[ -z ${NUMBER:-} ]]; then
	NUMBER=$(gh api "$repo/commits/$sha/pulls" | jq -er --arg sha "$sha" '
		[.[] | select(.state == "open" and .base.ref == "main" and .head.sha == $sha)]
		| select(length == 1) | .[0].number')
fi
[[ $NUMBER =~ ^[0-9]+$ ]] || exit 1
pr=$(gh api "$repo/pulls/$NUMBER")
if ! jq -e --arg sha "$sha" '.state == "open" and .base.ref == "main" and .head.sha == $sha' <<<"$pr" >/dev/null; then
	# Do not record a stale manual approval as a successful run.
	[[ ${1:-} != manual ]] || exit 1
	exit 0
fi

case "${1:-}" in
manual)
	if [[ ${APPROVAL_RESULT:-} == success ]] && owner_approved "${GITHUB_RUN_ID:?}"; then
		publish success "オーナーがテスト変更を承認しました"
	else
		publish failure "オーナーの承認を確認できませんでした"
		exit 1
	fi
	exit 0
	;;
finish)
	case "${VERDICT:-}" in
	approve) publish success "AI審査でテストの保護を確認" ;;
	reject) request_approval "AI審査で保護を確認できません" ;;
	*) request_approval "AI審査を完了できませんでした" ;;
	esac
	exit 0
	;;
esac

git fetch --quiet origin "refs/pull/$NUMBER/head"
status=0
report=$(node "$guard" HEAD "$sha") || status=$?
# Filenames can contain workflow commands or Markdown.
printf '%s\n' "$report" | sed 's/^/    /' >> "$GITHUB_STEP_SUMMARY"

case "$status" in
0) publish success "テストを弱める変更なし" ;;
2)
	echo "number=$NUMBER" >> "$GITHUB_OUTPUT"
	if previous_approval; then
		publish success "オーナー承認済み（変更なし、またはmainの自動取り込みのみ）"
	elif jq -e --arg repo "$GITHUB_REPOSITORY" '
		.head.repo.full_name == $repo and
		(.user.login == ($repo | split("/")[0]) or
		 .user.login == "yangbingyibot-ai[bot]" or
		 .user.login == "renovate[bot]" or .user.login == "github-actions[bot]")
	' <<<"$pr" >/dev/null; then
		publish pending "テスト変更をAIが審査中"
		printf '%s\n' "$report" > "$RUNNER_TEMP/findings.txt"
		echo "review=true" >> "$GITHUB_OUTPUT"
	else
		request_approval "AI審査対象外"
	fi
	;;
*)
	publish error "検査を実行できませんでした"
	exit 1
	;;
esac
