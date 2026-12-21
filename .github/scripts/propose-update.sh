#!/usr/bin/env bash
# The last step of .github/workflows/cyberchef-update.yml: push the update and open an issue about it.
set -euo pipefail

if ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Not a version: $VERSION" >&2
  exit 1
fi
branch="cyberchef-$VERSION"
if git ls-remote --exit-code --heads origin "$branch" > /dev/null; then
  echo "$branch was already proposed."
  exit 0
fi

git switch --create "$branch"
git apply --include=scripts/cyberchef.json --include=README.md --include='docs/*' "$UPDATE/changes.patch"
git add scripts/cyberchef.json README.md docs
git -c user.name="github-actions[bot]" -c user.email="41898282+github-actions[bot]@users.noreply.github.com" \
  commit --message "Update CyberChef to $VERSION."
git push origin "$branch"

{
  cat "$UPDATE/summary.md"
  echo
  if [ "$TESTS" = success ]; then
    echo "The tests pass with it on Ubuntu with Node 24 ([run]($RUN_URL))."
  else
    echo "**The tests fail with it** ([run]($RUN_URL)). It needs a fix on the branch before it can be merged."
  fi
  echo
  echo "[Open the pull request]($REPO_URL/compare/$BASE...$branch?expand=1). That runs the tests on every platform."
} > "$UPDATE/issue.md"
if ! gh issue create --title "CyberChef $VERSION is out" --body-file "$UPDATE/issue.md"; then
  # The branch marks the release as proposed, so without an issue nobody would hear of it.
  git push origin --delete "$branch"
  exit 1
fi
