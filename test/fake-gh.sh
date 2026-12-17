#!/bin/bash
# Stand-in for the GitHub CLI used by the tests.
echo "$@" >> "${FAKE_GH_LOG:-/tmp/fake-gh.log}"
case "$1 $2" in
  "pr create") echo "Creating pull request"; echo "https://github.com/example/demo/pull/7" ;;
  "repo list") echo "example/demo"; echo "example/other" ;;
  "repo clone") git clone -q "$FAKE_GH_ORIGIN" "$4" &&
    git -C "$4" remote set-url origin "https://github.com/$3.git" ;;
  *) echo "unsupported: $*" >&2; exit 1 ;;
esac
